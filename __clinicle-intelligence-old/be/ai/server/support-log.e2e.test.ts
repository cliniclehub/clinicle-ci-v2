// SPEC-P34 P3 §4 tests 15 to 17, 19 and 20 on a real server with a throwaway data folder and made-up people (an owner, an
// admin and a Clinicle support account): what support does is written to the support log before it runs, a request
// whose row cannot be written is not run, and only the owner reads the log and sets how long it is kept.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { hashPassword } from "./password-hash.ts";
import { createPeopleStore, PEOPLE_FILE } from "./people-store.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { workerPort } from "./testing/worker-port.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const posixOnly = describe.skipIf(process.platform === "win32");
const PASSWORD = "a long enough password";
const PEOPLE = { owner: "owner@clinic.example", admin: "admin@clinic.example", support: "sara@clinicle.example" } as const;
type Who = keyof typeof PEOPLE;
const REASON = "The owner asked by phone to hand over the clinic.";

posixOnly("SPEC-P34 P3: the support log on a real server", () => {
  const port = workerPort(28800, 10_000);
  const base = `http://127.0.0.1:${port}`;
  let child: ChildProcess | null = null;
  let home = "";
  let data = "";
  let log = "";
  const tokens: Partial<Record<Who, string>> = {};
  const ids = { admin: "" };

  const api = async (method: string, path: string, as: Who, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method, headers: { authorization: `Bearer ${tokens[as]}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, text, body: (() => { try { return JSON.parse(text); } catch { return null; } })() as any };
  };
  const entries = async () => {
    const answer = await api("GET", "/api/support-log", "owner");
    expect(answer.status, answer.text).toBe(200);
    return answer.body.entries as Array<{ kind: string; action: string; status: number | null; path: string | null }>;
  };

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "omb-support-log-"));
    data = join(home, ".openmausbot");
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "config.json"), JSON.stringify({ profile: { name: "Clinic" } }));
    const people = createPeopleStore(join(data, PEOPLE_FILE));
    const hash = await hashPassword(PASSWORD, { logN: 14 });
    people.create({ email: PEOPLE.owner, name: "Olive", role: "owner", passwordHash: hash });
    ids.admin = people.create({ email: PEOPLE.admin, name: "Adam", role: "admin", passwordHash: hash }).id;
    people.create({ email: PEOPLE.support, name: "Sara", role: "platform", passwordHash: hash });
    people.close();
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: join(SERVER_DIR, ".."),
      env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1), OMB_VITEST_E2E: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.on("data", (chunk) => (log += chunk));
    child.stderr!.on("data", (chunk) => (log += chunk));
    const deadline = Date.now() + 30_000;
    for (;;) {
      try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ }
      if (Date.now() > deadline) throw new Error(`server never came up:\n${log}`);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    for (const who of Object.keys(PEOPLE) as Who[]) {
      const res = await fetch(`${base}/api/auth/password`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: PEOPLE[who], password: PASSWORD, label: who }) });
      expect(res.status, `${who}: ${log.slice(-2_000)}`).toBe(200);
      tokens[who] = /=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")![1]!;
    }
  }, 60_000);
  afterAll(async () => {
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await waitForExit(child);
    }
    if (home) await removeTempDir(home);
  });

  it("writes support's sign-in, each request with its answer and each refused one (tests 16, 17)", async () => {
    expect((await api("GET", "/api/platform/overview", "support")).status).toBe(200);
    expect((await api("GET", "/api/auth/session", "support")).status).toBe(200);
    expect((await api("GET", "/api/admin-activity?note=CANARY-query", "support")).status).toBe(403);
    const rows = await entries();
    expect(rows.map(({ kind, action, status, path }) => [kind, action, status, path]).reverse()).toEqual([
      ["sign-in", "sign-in", null, null], ["request", "overview.view", 200, "/api/platform/overview"], ["request", "refused", 403, "/api/admin-activity"],
    ]);
    expect(JSON.stringify(rows)).not.toMatch(/CANARY-/);
  });

  it("answers 503 and does nothing when the row cannot be written (test 15)", async () => {
    const db = new DatabaseSync(join(data, PEOPLE_FILE));
    try {
      db.exec("CREATE TRIGGER support_log_read_only BEFORE INSERT ON support_log BEGIN SELECT RAISE(FAIL, 'read-only'); END");
      const refused = await api("POST", "/api/platform/owner", "support", { personId: ids.admin, reason: REASON });
      expect([refused.status, refused.body?.code, refused.body?.errorKey], log.slice(-2_000)).toEqual([503, "support_log_unavailable", "serverError.platform.logUnavailable"]);
    } finally {
      db.exec("DROP TRIGGER support_log_read_only");
      db.close();
    }
    const people = createPeopleStore(join(data, PEOPLE_FILE));
    try {
      expect(people.owner()?.email).toBe(PEOPLE.owner);
    } finally {
      people.close();
    }
  });

  it("reads to the owner only; the owner alone sets the retention, 30 to 3650 days (tests 19, 20)", async () => {
    expect((await api("GET", "/api/support-log", "admin")).status).toBe(403);
    expect((await api("GET", "/api/support-log", "support")).status).toBe(403);
    expect((await api("DELETE", "/api/support-log", "owner")).status).toBe(405);
    expect((await api("PATCH", "/api/config", "admin", { clinic: { supportLogRetentionDays: 90 } })).body?.code).toBe("owner_only");
    for (const days of [29, 3651]) expect([days, (await api("PATCH", "/api/config", "owner", { clinic: { supportLogRetentionDays: days } })).status]).toEqual([days, 400]);
    const saved = await api("PATCH", "/api/config", "owner", { clinic: { supportLogRetentionDays: 90 } });
    expect(saved.status, saved.text).toBe(200);
    expect((await api("GET", "/api/support-log", "owner")).body.retentionDays).toBe(90);
  });

  it("writes support's sign-out (test 17)", async () => {
    expect((await api("POST", "/api/auth/logout", "support")).status).toBeLessThan(300);
    expect((await entries())[0]).toMatchObject({ kind: "request", action: "sign-out", status: 200 });
  });
});
