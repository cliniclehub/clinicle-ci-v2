// A shared clinic server's hardening (A3) on real servers with throwaway data folders: local programs become a service
// that starts or changes no conversation, approvals start at Ask and stay under the clinic's ceiling, staff cannot widen,
// pairing codes are staff by default, the sign-in lists take nobody new, and records, backups and sign-ins are audited
// by person. (A15, a standing grant, is routes/bot-settings.test.ts: a card with an allow key needs a configured MCP tool.)
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { flushAdminActivity, readAdminActivityRange } from "./admin-activity.ts";
import { runPeopleCommand } from "./cli-people.ts";
import { runAccess } from "./cli.ts";
import { hashPassword } from "./password-hash.ts";
import { createPeopleStore, PEOPLE_FILE } from "./people-store.ts";
import { sectionsFileFor } from "./section-context.ts";
import { createTeamRoles } from "./team-roles.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { workerPort } from "./testing/worker-port.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLI = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const CAPABILITY_KEY = "clinic-hardening-fixture-capability";
const posixOnly = describe.skipIf(process.platform === "win32");
const PASSWORD = "a long enough password";

type Answer = { status: number; body: any };

function server(prefix: string) {
  const port = workerPort(28800, 10_000);
  const base = `http://127.0.0.1:${port}`;
  const state = { child: null as ChildProcess | null, home: "", data: "", log: "", tokens: {} as Record<string, string> };
  const api = async (method: string, path: string, as?: string, body?: unknown): Promise<Answer> => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(as ? { authorization: `Bearer ${state.tokens[as]}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: any = {};
    try { parsed = JSON.parse(text); } catch { /* a CSV or a download */ }
    return { status: res.status, body: parsed };
  };
  return {
    state, base, api,
    prepare() {
      state.home = mkdtempSync(join(tmpdir(), prefix));
      state.data = join(state.home, ".openmausbot");
      mkdirSync(state.data, { recursive: true });
      return state.data;
    },
    async start(env: NodeJS.ProcessEnv = {}) {
      const child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
        cwd: join(SERVER_DIR, ".."),
        env: {
          ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
          HOME: state.home, USERPROFILE: state.home, OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1),
          OMB_TEST_INTERNAL_CAPABILITY_KEY: CAPABILITY_KEY, ...env,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      state.child = child;
      child.stdout!.on("data", (chunk) => (state.log += chunk));
      child.stderr!.on("data", (chunk) => (state.log += chunk));
      const deadline = Date.now() + 30_000;
      for (;;) {
        try { if ((await fetch(`${base}/api/health`)).ok) return; } catch { /* not up yet */ }
        if (Date.now() > deadline) throw new Error(`server never came up:\n${state.log}`);
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    },
    async signIn(who: string, email: string) {
      const res = await fetch(`${base}/api/auth/password`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: email, password: PASSWORD, label: who }) });
      expect(res.status, `${who}: ${state.log.slice(-2_000)}`).toBe(200);
      state.tokens[who] = /=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")![1]!;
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

async function waitFor<T>(read: () => Promise<T | null | undefined>, ms = 15_000): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

const audit = async (data: string) => {
  await new Promise((resolve) => setTimeout(resolve, 200));
  await flushAdminActivity(data);
  return readAdminActivityRange(data, { from: new Date(Date.now() - 3_600_000), to: new Date(Date.now() + 60_000) });
};

posixOnly("A28, X2, X3: a one-person server that becomes a clinic, without a restart", () => {
  const one = server("omb-clinic-loopback-");
  let botId = "";
  let threadId = "";

  beforeAll(async () => {
    one.prepare();
    await one.start({ OMB_LOOPBACK_TRUST: "owner" });
  }, 60_000);
  afterAll(() => one.stop());

  it("is the machine's owner's while one person or nobody has an account; its conversation routes as today", async () => {
    expect((await one.api("GET", "/api/auth/session")).body).toMatchObject({ kind: "loopback", role: "local", scopes: ["admin", "client"] });
    const bot = await one.api("POST", "/api/bots", undefined, { name: "Desk" });
    expect(bot.status, JSON.stringify(bot.body)).toBe(201);
    botId = bot.body.bot.id;
    threadId = bot.body.bot.threadId;
    expect((await one.api("POST", `/api/bots/${botId}/tasks`, undefined, {})).status).toBe(201);
    expect((await one.api("GET", "/api/bots")).body.bots.find((found: { id: string }) => found.id === botId).approvalMode).toBe("full");
    // A21: a code that names no scopes is chat and approvals only, on a one-person server too.
    const code = await one.api("POST", "/api/auth/pairing", undefined, { label: "Colleague" });
    expect(code.status).toBe(200);
    const pairings = (await one.api("GET", "/api/auth/pairing")).body.pairings as Array<{ id: string; scopes: string[] }>;
    expect(pairings.find((pairing) => pairing.id === code.body.id)?.scopes).toEqual(["client"]);
  });

  it("turns local programs into a service once a second person has an account (CLI), and ignores OMB_LOOPBACK_TRUST=owner", async () => {
    const saved = process.env.OMB_DATA_DIR;
    const io = { log: () => {}, error: () => {}, interactive: false, ask: async () => "", secret: async () => "", piped: async () => "" };
    try {
      expect(await runPeopleCommand(["people", "owner", "owner@clinic.example", "--data-dir", one.state.data], io)).toBe(0);
      expect(await runPeopleCommand(["people", "add", "staff@clinic.example", "--data-dir", one.state.data], io)).toBe(0);
    } finally {
      if (saved === undefined) delete process.env.OMB_DATA_DIR;
      else process.env.OMB_DATA_DIR = saved;
    }
    const service = await waitFor(async () => {
      const session = await one.api("GET", "/api/auth/session");
      return session.body.role === "service" ? session.body : null;
    });
    expect(service, one.state.log.slice(-2_000)).toMatchObject({ kind: "loopback", trust: "service", role: "service", scopes: ["client"] });
    expect((await one.api("PUT", "/api/config", undefined, { language: "en" })).status).toBe(403);
    expect(one.state.log.match(/OMB_LOOPBACK_TRUST=owner is ignored on a clinic server several people sign in to/g)).toHaveLength(1);
    // A32: a bot with no level of its own now starts conversations at Ask.
    expect((await one.api("GET", "/api/bots")).body.bots.find((found: { id: string }) => found.id === botId).approvalMode).toBe("ask");
  });

  it("X2: refuses a service on the routes that start or change a conversation; capability routes still work", async () => {
    for (const [method, path] of [
      ["POST", `/api/bots/${botId}/tasks`],
      ["POST", `/api/bots/${botId}/messages/guarded`],
      ["POST", `/api/bots/${botId}/requests/job_0123456789abcdef/interrupt`],
      ["DELETE", `/api/bots/${botId}/queue/queue-1`],
      ["POST", `/api/threads/${threadId}/respond`],
    ] as const) {
      const refused = await one.api(method, path, undefined, method === "DELETE" ? undefined : {});
      expect([refused.status, refused.body.code, refused.body.errorKey], `${method} ${path}`).toEqual([403, "service_refused", "serverError.clinic.localProgram"]);
    }
    const minted = await fetch(`${one.base}/api/testing/internal-capability`, {
      method: "POST", headers: { "content-type": "application/json", "x-openmausbot-test-capability": CAPABILITY_KEY },
      body: JSON.stringify({ botId, threadId }),
    });
    expect(minted.status).toBe(201);
    const { token } = await minted.json() as { token: string };
    expect((await fetch(`${one.base}/api/internal/agents`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
  });
});

posixOnly("a shared clinic server's approvals, pairing, settings, backups and records", () => {
  const clinic = server("omb-clinic-hardening-");
  const PEOPLE = { owner: "owner@clinic.example", admin: "admin@clinic.example", head: "head@clinic.example", staff: "staff@clinic.example" } as const;
  let nurse = { id: "", threadId: "" };
  let general = { id: "", threadId: "" };

  beforeAll(async () => {
    chmodSync(FAKE_CLI, 0o755);
    const data = clinic.prepare();
    writeFileSync(join(data, "config.json"), JSON.stringify({
      clinic: { approvalCeiling: "full" },
      signIn: { admins: ["listadmin@clinic.example"], members: ["old@clinic.example", "@old.example"] },
      instances: { grok: { driver: "grokAgent", environment: { FAKE_ACP_MODE: "permission" }, config: { cli: FAKE_CLI, fullAuto: false } } },
    }));
    writeFileSync(join(data, "section-contexts.json"), JSON.stringify(sectionsFileFor(["Nursing"])));
    createTeamRoles(data).set("Nursing", { members: [PEOPLE.head, PEOPLE.staff], managers: [PEOPLE.head], access: "chat" });
    const people = createPeopleStore(join(data, PEOPLE_FILE));
    const hash = await hashPassword(PASSWORD, { logN: 14 });
    for (const [role, email] of [["owner", PEOPLE.owner], ["admin", PEOPLE.admin], ["staff", PEOPLE.head], ["staff", PEOPLE.staff]] as const) people.create({ email, role, passwordHash: hash });
    people.close();
    await clinic.start();
    for (const [who, email] of Object.entries(PEOPLE)) await clinic.signIn(who, email);
    const made = async (name: string, section: string, extra: Record<string, unknown> = {}) => {
      const created = await clinic.api("POST", "/api/bots", "owner", { name, section });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const patched = await clinic.api("PATCH", `/api/bots/${created.body.bot.id}`, "owner", { modelSelection: { instanceId: "grok", model: "fake-model" }, ...extra });
      expect(patched.status, JSON.stringify(patched.body)).toBe(200);
      return { id: created.body.bot.id as string, threadId: created.body.bot.threadId as string };
    };
    nurse = await made("Nurse bot", "Nursing");
    // Stored at Full while the owner's ceiling still allows it.
    general = await made("General bot", "", { approvalMode: "full" });
  }, 90_000);
  afterAll(() => clinic.stop());

  it("audits every sign-in by person", async () => {
    const rows = (await audit(clinic.state.data)).filter((row) => row.action === "signin");
    expect(rows.map((row) => row.target?.name).sort()).toEqual(Object.values(PEOPLE).sort());
    expect(rows[0]!.after).toEqual({ method: "password" });
  });

  it("A32, X6, A19, K15: runs at Ask by default and nothing above the ceiling the owner sets", async () => {
    const bots = async () => (await clinic.api("GET", "/api/bots", "owner")).body.bots as Array<{ id: string; approvalMode: string }>;
    expect((await bots()).find((bot) => bot.id === nurse.id)?.approvalMode).toBe("ask");
    expect((await bots()).find((bot) => bot.id === general.id)?.approvalMode).toBe("full");
    const byAdmin = await clinic.api("PATCH", "/api/config", "admin", { clinic: { approvalCeiling: "auto" } });
    expect([byAdmin.status, byAdmin.body.code]).toEqual([403, "owner_only"]);
    for (const patch of [{ decisions: { retentionDays: 30 } }, { threads: { eventLogRetentionDays: 7 } }]) {
      expect((await clinic.api("PATCH", "/api/config", "admin", patch)).body.code, JSON.stringify(patch)).toBe("owner_only");
    }
    const above = await clinic.api("PATCH", "/api/config", "owner", { clinic: { approvalDefault: "full", approvalCeiling: "auto" } });
    expect([above.status, above.body.code]).toEqual([400, "default_above_ceiling"]);
    expect((await clinic.api("PATCH", "/api/config", "owner", { clinic: { approvalCeiling: "auto" } })).status).toBe(200);
    expect((await clinic.api("GET", "/api/auth/session", "staff")).body.clinic).toMatchObject({ shared: true, approvalDefault: "ask", approvalCeiling: "auto" });
    expect((await bots()).find((bot) => bot.id === general.id)?.approvalMode).toBe("auto");
    // A saved New bot default above the ceiling is held to it; only a level asked for explicitly is refused.
    expect((await clinic.api("PATCH", "/api/config", "owner", { newBotDefaults: { profile: { approvalMode: "full" } } })).status).toBe(200);
    const fromDefaults = await clinic.api("POST", "/api/bots", "owner", { name: "Defaults bot" });
    expect(fromDefaults.status, JSON.stringify(fromDefaults.body)).toBe(201);
    const stored = await waitFor(async () => {
      const saved = (JSON.parse(readFileSync(join(clinic.state.data, "bots.json"), "utf8")) as Array<{ id: string; approvalMode?: string }>)
        .find((bot) => bot.id === fromDefaults.body.bot.id);
      return saved?.approvalMode;
    });
    expect(stored).toBe("auto");
    const asked = await clinic.api("POST", "/api/bots", "owner", { name: "Asked bot", settings: { approvalMode: "full" } });
    expect([asked.status, asked.body.code], JSON.stringify(asked.body)).toEqual([403, "approval_ceiling"]);
    expect((await clinic.api("PATCH", "/api/config", "owner", { newBotDefaults: { profile: {} } })).status).toBe(200);
  });

  it("A14: staff never widen a conversation, the bot's head up to Auto, admins up to the ceiling", async () => {
    const task = await clinic.api("POST", `/api/bots/${nurse.id}/tasks`, "staff", { select: false });
    expect(task.status, JSON.stringify(task.body)).toBe(201);
    const tid = task.body.task.threadId as string;
    const patch = (who: string, body: Record<string, unknown>, bot = nurse.id, thread = tid) => clinic.api("PATCH", `/api/bots/${bot}/tasks/${thread}`, who, { acknowledgeLocalAuto: true, ...body });
    for (const mode of ["auto", "edits", "full"]) {
      const refused = await patch("staff", { approvalMode: mode });
      expect([refused.status, refused.body.code], mode).toEqual([403, "approval_widen"]);
    }
    expect((await patch("staff", { autoApprove: true })).body.code).toBe("approval_widen");
    expect((await patch("staff", { approvalMode: "ask" })).status).toBe(200);
    // Each conversation is its starter's alone here (B§3.6): the head and the admin widen conversations of their own,
    // and someone else's is no conversation of theirs.
    const own = async (who: string, bot = nurse.id) => {
      const made = await clinic.api("POST", `/api/bots/${bot}/tasks`, who, { select: false });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      return made.body.task.threadId as string;
    };
    expect((await patch("head", { approvalMode: "auto" })).status, "the staff member's conversation").toBe(404);
    const headTid = await own("head");
    const headFull = await patch("head", { approvalMode: "full" }, nurse.id, headTid);
    expect([headFull.status, headFull.body.code, headFull.body.errorParams]).toEqual([403, "approval_ceiling", { mode: "auto" }]);
    expect((await patch("head", { approvalMode: "auto" }, nurse.id, headTid)).status).toBe(200);
    expect((await patch("head", { approvalMode: "ask" }, nurse.id, headTid)).status, "lowering is everyone's").toBe(200);
    // The General bot runs at Auto (its Full, held to the ceiling); its conversations start there.
    const elsewhere = await own("head", general.id);
    expect((await patch("head", { approvalMode: "ask" }, general.id, elsewhere)).status).toBe(200);
    expect((await patch("head", { approvalMode: "auto" }, general.id, elsewhere)).body.code, "not their department's bot").toBe("approval_widen");
    // Taking the bot's level again (refreshPermissions) widens Ask to Auto here: the same rule.
    const staffGeneral = await own("staff", general.id);
    expect((await patch("staff", { approvalMode: "ask" }, general.id, staffGeneral)).status).toBe(200);
    const refresh = await patch("staff", { refreshPermissions: true }, general.id, staffGeneral);
    expect([refresh.status, refresh.body.code], JSON.stringify(refresh.body)).toEqual([403, "approval_widen"]);
    const adminGeneral = await own("admin", general.id);
    expect((await patch("admin", { approvalMode: "ask" }, general.id, adminGeneral)).status).toBe(200);
    expect((await patch("admin", { refreshPermissions: true }, general.id, adminGeneral)).status).toBe(200);
    const adminTid = await own("admin");
    expect((await patch("admin", { approvalMode: "full" }, nurse.id, adminTid)).body.code).toBe("approval_ceiling");
    expect((await patch("admin", { approvalMode: "auto" }, nurse.id, adminTid)).status).toBe(200);
    // A bot's own level has the same caps.
    const botFull = await clinic.api("PATCH", `/api/bots/${nurse.id}`, "admin", { approvalMode: "full" });
    expect(botFull.body.code, JSON.stringify(botFull.body)).toBe("approval_ceiling");
  });

  it("A21: pairs staff by default, and only the owner hands out full access", async () => {
    const code = await clinic.api("POST", "/api/auth/pairing", "admin", { label: "Front desk tablet" });
    expect(code.status).toBe(200);
    const pairings = (await clinic.api("GET", "/api/auth/pairing", "admin")).body.pairings as Array<{ id: string; scopes: string[] }>;
    expect(pairings.find((pairing) => pairing.id === code.body.id)?.scopes).toEqual(["client"]);
    const refused = await clinic.api("POST", "/api/auth/pairing", "admin", { scopes: ["admin", "client"] });
    expect([refused.status, refused.body.code]).toEqual([403, "owner_only"]);
    expect((await clinic.api("POST", "/api/auth/pairing", "owner", { scopes: ["admin", "client"] })).status).toBe(200);
  });

  it("X8: adds nobody to a sign-in list, not even for the owner; removing stays", async () => {
    const io = { log: () => {}, error: () => {}, ask: async () => "" };
    const access = (email: string) => runAccess({ command: "access", accessAction: "remove", email, port: 1, dataDir: clinic.state.data, tailscale: false, tunnel: false, client: false, pair: true, json: false }, io);
    const listRows = () => { const people = createPeopleStore(join(clinic.state.data, PEOPLE_FILE)); try { return JSON.parse(people.meta("list_rows") ?? "null") as string[]; } finally { people.close(); } };
    // An admin sending only the members keeps signIn.admins as config.json has it, and its list rows.
    const membersOnly = await clinic.api("PATCH", "/api/config", "admin", { signIn: { members: ["old@clinic.example", "@old.example"] } });
    expect(membersOnly.status, JSON.stringify(membersOnly.body)).toBe(200);
    expect(JSON.parse(readFileSync(join(clinic.state.data, "config.json"), "utf8")).signIn.admins).toEqual(["listadmin@clinic.example"]);
    expect(listRows()).toEqual(expect.arrayContaining(["listadmin@clinic.example", "old@clinic.example"]));
    // Then the command line takes the list admin off: noticed at a later request, and the command line's, not the admin's.
    expect(await access("listadmin@clinic.example")).toBe(0);
    const offByCli = await waitFor(async () => {
      await clinic.api("GET", "/api/auth/session", "owner");
      return (await audit(clinic.state.data)).find((row) => row.action === "account.update" && row.target?.name === "listadmin@clinic.example");
    });
    expect(offByCli?.actor).toEqual({ kind: "cli" });
    // Taken off the file outside the server, then Settings sends the list it showed before: that is an addition.
    expect(await access("@old.example")).toBe(0);
    const stale = await clinic.api("PATCH", "/api/config", "owner", { signIn: { members: ["old@clinic.example", "@old.example"] } });
    expect([stale.status, stale.body.code]).toEqual([409, "people_store"]);
    for (const signIn of [{ members: ["old@clinic.example", "@clinic.example"] }, { members: ["old@clinic.example", "new@clinic.example"] }, { admins: ["new@clinic.example"] }]) {
      const refused = await clinic.api("PATCH", "/api/config", "owner", { signIn });
      expect([refused.status, refused.body.code], JSON.stringify(signIn)).toEqual([409, "people_store"]);
    }
    expect((await clinic.api("PATCH", "/api/config", "owner", { signIn: { admins: [], members: [] } })).status).toBe(200);
    // Taking old@ off disabled the account migration made for it, recorded as the owner's change.
    const off = (await audit(clinic.state.data)).filter((row) => row.action === "account.update" && row.target?.name === "old@clinic.example");
    expect(off.map((row) => [row.changed, row.after, (row.actor as { email?: string }).email])).toEqual([[["status"], { status: "disabled" }, PEOPLE.owner]]);
  });

  it("leaves backups to the owner", async () => {
    const refused = await clinic.api("GET", "/api/workspace-backup/status", "admin");
    expect([refused.status, refused.body.code]).toEqual([403, "owner_only"]);
    expect((await clinic.api("GET", "/api/workspace-backup/status", "owner")).status).toBe(200);
  });

  it("X17: writes one records.export row naming the person for each records download, and conversation rows by bot", async () => {
    for (const path of ["/api/usage.csv", "/api/admin-activity.csv", "/api/decisions.csv"]) expect((await clinic.api("GET", path, "admin")).status, path).toBe(200);
    const task = await clinic.api("POST", `/api/bots/${nurse.id}/tasks`, "owner", { title: "Private title", select: false });
    const tid = task.body.task.threadId as string;
    expect((await clinic.api("GET", `/api/threads/${tid}/export`, "owner")).status).toBe(200);
    expect((await clinic.api("DELETE", `/api/bots/${nurse.id}/tasks/${tid}`, "owner")).status).toBe(200);
    const rows = await audit(clinic.state.data);
    const exports = rows.filter((row) => row.action === "records.export");
    expect(exports.map((row) => [row.category, row.target?.id, (row.actor as { email?: string }).email])).toEqual([
      ["data", "usage", PEOPLE.admin], ["data", "activity", PEOPLE.admin], ["data", "decisions", PEOPLE.admin],
    ]);
    expect(rows.filter((row) => row.category === "conversation").map((row) => [row.action, row.target])).toEqual([
      ["conversation.export", { kind: "conversation", id: tid, name: "Nurse bot" }],
      ["conversation.delete", { kind: "conversation", id: tid, name: "Nurse bot" }],
    ]);
    expect(JSON.stringify(rows)).not.toContain("Private title");
  });
});
