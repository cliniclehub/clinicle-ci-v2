// OMB_PLATFORM_PORT on a real server: platform admins sign in and are served only on that address, and nobody else is.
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
const PORT = workerPort(38800, 10_000);
const MAIN = `http://127.0.0.1:${PORT}`;
const SUPPORT = `http://127.0.0.1:${PORT + 2}`;
const PASSWORD = "a long enough password";
const OWNER = "owner@clinic.example";
const PLATFORM = "support@clinicle.example";

let child: ChildProcess;
let home: string;
let log = "";

const call = async (base: string, method: string, path: string, token?: string, body?: unknown) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any = {};
  try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: parsed, cookie: res.headers.get("set-cookie") };
};
const signIn = (base: string, username: string) => call(base, "POST", "/api/auth/password", undefined, { username, password: PASSWORD });
const token = async (base: string, username: string) => /=([^;]+)/.exec((await signIn(base, username)).cookie!)![1]!;

describe.skipIf(process.platform === "win32")("a separate address for the platform admin", () => {
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "omb-platform-address-"));
    const data = join(home, ".openmausbot");
    mkdirSync(data, { recursive: true });
    const people = createPeopleStore(join(data, PEOPLE_FILE));
    const hash = await hashPassword(PASSWORD, { logN: 14 });
    people.create({ email: OWNER, role: "owner", passwordHash: hash });
    // A second person: a clinic server several people sign in to, where this machine is not the owner.
    people.create({ email: "staff@clinic.example", role: "staff", passwordHash: hash });
    people.create({ email: PLATFORM, role: "platform", passwordHash: hash });
    people.close();
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: join(SERVER_DIR, ".."),
      env: {
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        HOME: home, USERPROFILE: home, OMB_PORT: String(PORT), OMB_WEBHOOK_PORT: String(PORT + 1), OMB_PLATFORM_PORT: String(PORT + 2),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.on("data", (chunk) => (log += chunk));
    child.stderr!.on("data", (chunk) => (log += chunk));
    const deadline = Date.now() + 30_000;
    for (;;) {
      try { if ((await fetch(`${MAIN}/api/health`)).ok && (await fetch(`${SUPPORT}/`)).status > 0) break; } catch { /* not up yet */ }
      if (Date.now() > deadline) throw new Error(`server never came up:\n${log}`);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }, 60_000);

  afterAll(async () => {
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await waitForExit(child);
    }
    if (home) await removeTempDir(home);
  });

  it("signs each account in on its own address only, with the wrong password's answer elsewhere", async () => {
    for (const [base, username] of [[MAIN, PLATFORM], [SUPPORT, OWNER]] as const) {
      const refused = await signIn(base, username);
      expect([refused.status, refused.body.code, refused.cookie]).toEqual([401, "password_wrong", null]);
    }
    expect((await signIn(MAIN, OWNER)).status).toBe(200);
    expect((await signIn(SUPPORT, PLATFORM)).status).toBe(200);
  });

  it("changes no password from the wrong address", async () => {
    for (const [base, username] of [[MAIN, PLATFORM], [SUPPORT, OWNER]] as const) {
      const refused = await call(base, "POST", "/api/auth/password/change", undefined, { username, password: PASSWORD, newPassword: "another long enough password" });
      expect(refused.status).toBe(401);
    }
    expect((await signIn(MAIN, OWNER)).status).toBe(200);
    expect((await signIn(SUPPORT, PLATFORM)).status).toBe(200);
  });

  it("refuses a session carried to the other address", async () => {
    const support = await token(SUPPORT, PLATFORM);
    const owner = await token(MAIN, OWNER);
    expect((await call(SUPPORT, "GET", "/api/platform/overview", support)).status).toBe(200);
    expect((await call(MAIN, "GET", "/api/platform/overview", support)).status).toBe(403);
    expect((await call(MAIN, "GET", "/api/auth/session", support)).status).toBe(403);
    expect((await call(MAIN, "GET", "/api/people", owner)).status).toBe(200);
    expect((await call(SUPPORT, "GET", "/api/auth/session", owner)).status).toBe(403);
  });

  it("answers this machine's own unsigned calls on the platform address only with what is public", async () => {
    expect((await call(SUPPORT, "GET", "/api/health")).status).toBe(403);
    expect((await call(MAIN, "GET", "/api/health")).status).toBe(200);
  });

  it("serves the platform address nothing but the support page's routes", async () => {
    const owner = await token(MAIN, OWNER);
    expect((await call(SUPPORT, "GET", "/api/people", owner)).status).toBe(404);
    expect((await call(SUPPORT, "GET", "/api/bots", owner)).status).toBe(404);
    expect((await call(SUPPORT, "POST", "/api/auth/pair", undefined, { code: "000000" })).status).toBe(404);
    expect((await call(SUPPORT, "POST", "/api/auth/email/start", undefined, { email: OWNER })).status).toBe(404);
  });
});
