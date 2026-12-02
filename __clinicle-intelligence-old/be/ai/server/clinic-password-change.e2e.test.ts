// Part D test 33 on a real server: an account made by the owner signs in with its temporary password, is asked for its
// own (409, no cookie), changes it on the public route (K26 body) and is signed in; the temporary password then fails,
// and a later change ends the account's other session. The environment tells the sign-in page these are accounts.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { hashPassword } from "./password-hash.ts";
import { createPeopleStore, PEOPLE_FILE } from "./people-store.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { workerPort } from "./testing/worker-port.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
/** OMB_TEST_PORTS=FROM-TO keeps this suite's server (and the port above it) in a range of its own. */
const range = /^(\d+)-(\d+)$/.exec(process.env.OMB_TEST_PORTS?.trim() ?? "");
const PORT = range ? Number(range[1]) : workerPort(28800, 10_000);
const BASE = `http://127.0.0.1:${PORT}`;
const posixOnly = describe.skipIf(process.platform === "win32");
const OWNER = "owner@clinic.example";
const OWNER_PASSWORD = "the owner's long password";
const STAFF = "nurse@clinic.example";
const CHOSEN = "my very own password";
const CHOSEN_AGAIN = "another long password";

let child: ChildProcess;
let home: string;
let log = "";
let ownerToken = "";

const post = (path: string, body: unknown, token?: string) => fetch(`${BASE}${path}`, {
  method: "POST",
  headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(body),
});
const cookieToken = (res: Response) => /=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1] ?? null;
const sessionStatus = async (token: string) => (await fetch(`${BASE}/api/auth/session`, { headers: { authorization: `Bearer ${token}` } })).status;

posixOnly("changing a temporary password on a real server", () => {
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "omb-clinic-password-"));
    const data = join(home, ".openmausbot");
    mkdirSync(data, { recursive: true });
    const people = createPeopleStore(join(data, PEOPLE_FILE));
    people.create({ email: OWNER, role: "owner", passwordHash: await hashPassword(OWNER_PASSWORD, { logN: 14 }) });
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
    const signedIn = await post("/api/auth/password", { username: OWNER, password: OWNER_PASSWORD, label: "owner" });
    expect(signedIn.status, log).toBe(200);
    ownerToken = cookieToken(signedIn)!;
  }, 60_000);

  afterAll(async () => {
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await waitForExit(child);
    }
    if (home) await removeTempDir(home);
  });

  it("tells the sign-in page that people sign in here with an email and password", async () => {
    const environment = await (await fetch(`${BASE}/.well-known/openmausbot/environment`)).json() as { capabilities: { signInMethods?: Record<string, unknown> } };
    expect(environment.capabilities.signInMethods).toMatchObject({ password: true, accounts: true });
  });

  it("D33: a temporary password asks for a new one with no session, the change signs in, and the temporary one stops working", async () => {
    const made = await post("/api/people", { email: STAFF, role: "staff" }, ownerToken);
    expect(made.status, log).toBe(201);
    const { temporaryPassword } = await made.json() as { temporaryPassword: string };

    const first = await post("/api/auth/password", { username: STAFF, password: temporaryPassword, label: "Chrome on Mac" });
    expect([first.status, (await first.json() as { code?: string }).code]).toEqual([409, "password_change_required"]);
    expect(first.headers.get("set-cookie")).toBeNull();

    for (const [newPassword, code] of [["short", "password_weak"], [temporaryPassword, "password_same"]] as const) {
      const refused = await post("/api/auth/password/change", { username: STAFF, password: temporaryPassword, newPassword });
      const body = await refused.json() as { code?: string; errorKey?: string };
      expect([refused.status, body.code], code).toEqual([400, code]);
      expect(body.errorKey).toMatch(/^serverError\.password\./);
      expect(refused.headers.get("set-cookie")).toBeNull();
    }

    const changed = await post("/api/auth/password/change", { username: STAFF, password: temporaryPassword, newPassword: CHOSEN, label: "Chrome on Mac" });
    expect(changed.status).toBe(200);
    const changedToken = cookieToken(changed);
    expect(changedToken).toBeTruthy();
    expect(await sessionStatus(changedToken!)).toBe(200);

    const stale = await post("/api/auth/password", { username: STAFF, password: temporaryPassword, label: "Chrome on Mac" });
    expect(stale.status).toBe(401);
    expect(stale.headers.get("set-cookie")).toBeNull();

    // A second session of the same account ends when the password is changed again from somewhere else.
    const second = await post("/api/auth/password", { username: STAFF, password: CHOSEN, label: "phone" });
    expect(second.status).toBe(200);
    const secondToken = cookieToken(second)!;
    const again = await post("/api/auth/password/change", { username: STAFF, password: CHOSEN, newPassword: CHOSEN_AGAIN, label: "laptop" });
    expect(again.status).toBe(200);
    await vi.waitFor(async () => expect(await sessionStatus(secondToken)).toBe(401), { timeout: 2_000, interval: 100 });
    expect(await sessionStatus(cookieToken(again)!)).toBe(200);
  });
});
