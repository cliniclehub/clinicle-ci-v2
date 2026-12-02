// EK-C4 through the real hand-back: Ada (Doctors) asks a clinic-wide bot, which hands work to the Doctors bot (published
// with Live SQL on a finance connector of Settings → Databases, merge E2). While that child turn runs it uses its Data,
// then finishes; the coordination's finish()
// copies the child's Doctors mark onto Ada's own conversation, which can then not be shared with an admin outside Doctors.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { launchVerificationServer, verificationServerEnvironment } from "../../../../devops/scripts/agent-app/control-omb.ts";
import { defaultCapabilityConfig } from "../../shared/agent-platform.ts";
import { hashPassword } from "../password-hash.ts";
import { createPeopleStore, PEOPLE_FILE } from "../people-store.ts";
import { sectionsFileFor } from "../section-context.ts";
import { createTeamRoles } from "../team-roles.ts";
import { waitForExit } from "../testing/cleanup.ts";

const CAPABILITY_KEY = "clinic-data-handback-e2e-capability-0123456789";
const PASSWORD = "a long enough password";
const FAKE_CLI = fileURLToPath(new URL("../testing/fake-acp-cli.ts", import.meta.url));
const PEOPLE = { boss: "boss@clinic.example", eve: "eve@clinic.example", ada: "ada@clinic.example" } as const;
type Who = keyof typeof PEOPLE;

it.skipIf(process.platform === "win32")("EK-C4: a delegated child's clinic-data mark reaches the asking conversation at hand-back", async () => {
  const fixture = await launchVerificationServer();
  const { dataDir, url, logPath } = fixture.info;
  const scratch = mkdtempSync(join(tmpdir(), "omb-handback-"));
  const gate = join(scratch, "gate"), started = join(scratch, "started");
  let server: ChildProcess | undefined;
  const tokens: Partial<Record<Who, string>> = {};
  const api = async (method: string, path: string, as: Who, body?: unknown) => {
    const response = await fetch(url + path, {
      method, signal: AbortSignal.timeout(60_000),
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), authorization: `Bearer ${tokens[as]}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let parsed: any = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { raw: text }; }
    return { status: response.status, body: parsed };
  };
  try {
    await waitForExit(fixture.child, { signal: "SIGTERM" });
    chmodSync(FAKE_CLI, 0o755);
    const configFile = join(dataDir, "config.json");
    const config = existsSync(configFile) ? JSON.parse(readFileSync(configFile, "utf8")) : {};
    writeFileSync(configFile, JSON.stringify({ ...config, instances: { ...config.instances,
      asker: { driver: "grokAgent", environment: { FAKE_ACP_MODE: "delegate-peer" }, config: { cli: FAKE_CLI, fullAuto: true } },
      held: { driver: "grokAgent", environment: { FAKE_ACP_MODE: "echo-gated", FAKE_ACP_GATE_FILE: gate, FAKE_ACP_STARTED_FILE: started }, config: { cli: FAKE_CLI, fullAuto: true } },
    } }));
    const people = createPeopleStore(join(dataDir, PEOPLE_FILE));
    const hash = await hashPassword(PASSWORD, { logN: 14 });
    for (const [who, role] of [["boss", "admin"], ["eve", "admin"], ["ada", "staff"]] as const) people.create({ email: PEOPLE[who], name: who, role, passwordHash: hash });
    people.close();
    writeFileSync(join(dataDir, "section-contexts.json"), JSON.stringify(sectionsFileFor(["Doctors"])));
    createTeamRoles(dataDir).set("Doctors", { members: [PEOPLE.ada], managers: [], access: "chat" });

    const log = openSync(logPath, "a", 0o600);
    server = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("../index.ts", import.meta.url))], {
      cwd: fileURLToPath(new URL("../../../..", import.meta.url)),
      env: { ...verificationServerEnvironment({}, dataDir, Number(new URL(url).port)), OMB_TEST_INTERNAL_CAPABILITY_KEY: CAPABILITY_KEY },
      stdio: ["ignore", log, log],
    });
    closeSync(log);
    await expect.poll(async () => {
      try { return (await fetch(url + "/api/health", { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
    }, { timeout: 30_000 }).toBe(true);
    for (const who of Object.keys(PEOPLE) as Who[]) {
      const res = await fetch(`${url}/api/auth/password`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: PEOPLE[who], password: PASSWORD, label: who }) });
      expect(res.status, readFileSync(logPath, "utf8").slice(-2_000)).toBe(200);
      tokens[who] = /=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")![1]!;
    }

    const connector = await api("POST", "/api/sqlserver-connections", "boss", { name: "erp", server: "127.0.0.1", database: "Erp", user: "reader", password: "pw", tier: "finance" });
    expect(connector.status, JSON.stringify(connector.body)).toBe(201);
    const set = await api("POST", "/api/agent-platform/sql/mapping-sets", "boss", { connectorId: connector.body.connection.id, name: "Journals", audience: { everyone: true, teams: [], people: [] },
      definition: { objects: [{ name: "dbo.ci_gl_journals", columns: [{ name: "amount" }] }] } });
    // R6: two admins, so the second one approves.
    expect((await api("POST", `/api/agent-platform/sql/mapping-sets/${set.body.id}/approve`, "eve", {})).status).toBe(200);
    // The fixture's own bot asks: it hands work to the first other bot it lists, and the Doctors bot is the only one.
    const asker = ((await api("GET", "/api/bots?messages=0", "boss")).body.bots as Array<{ id: string }>)[0]!;
    const doctors = (await api("POST", "/api/bots", "boss", { name: "Doctors bot", section: "Doctors" })).body.bot as { id: string };
    expect((await api("PATCH", `/api/bots/${asker.id}`, "boss", { modelSelection: { instanceId: "asker", model: "fake-model" } })).status).toBe(200);
    expect((await api("PATCH", `/api/bots/${doctors.id}`, "boss", { modelSelection: { instanceId: "held", model: "fake-model" } })).status).toBe(200);
    const sqlConfig = defaultCapabilityConfig("analytics");
    sqlConfig.access = { everyone: true, teams: [], people: [] };
    sqlConfig.capabilities.conversationMemory.enabled = false;
    sqlConfig.capabilities.sqlKnowledge.mappingSetIds = [set.body.id];
    Object.assign(sqlConfig.capabilities.sqlExecution, { connectorId: connector.body.connection.id, mappingSetIds: [set.body.id], allowedObjects: ["dbo.ci_gl_journals"] });
    expect((await api("PUT", `/api/agent-platform/bots/${doctors.id}/draft`, "boss", { config: sqlConfig })).status).toBe(200);
    const published = await api("POST", `/api/agent-platform/bots/${doctors.id}/publish`, "boss", {});
    expect(published.status, JSON.stringify(published.body)).toBe(200);

    const mine = (await api("POST", `/api/bots/${asker.id}/tasks`, "ada", { select: false })).body.task.threadId as string;
    expect((await api("POST", `/api/bots/${asker.id}/messages`, "ada", { text: "Ask the doctors for the journals", threadId: mine })).status).toBeLessThan(300);

    // The child turn on the Doctors bot is running (held at its gate): it uses the locked bot's Data now.
    try {
      await expect.poll(() => existsSync(started), { timeout: 60_000 }).toBe(true);
    } catch (error) {
      const said = (await api("GET", `/api/threads/${mine}/messages?limit=50`, "ada")).body;
      throw new Error(`the child never started: ${JSON.stringify(said).slice(-3_000)}\n${readFileSync(logPath, "utf8").slice(-3_000)}`, { cause: error });
    }
    const tasksOf = async (botId: string) => (((await api("GET", "/api/bots?messages=0", "ada")).body.bots as Array<{ id: string; tasks?: Array<{ threadId: string; openedBy?: { botId?: string }; lockedData?: unknown }> }>)
      .find((bot) => bot.id === botId)?.tasks ?? []);
    const child = (await tasksOf(doctors.id)).find((task) => task.openedBy?.botId === asker.id)!;
    expect(child, JSON.stringify(await tasksOf(doctors.id))).toBeDefined();
    const childFolder = join(dataDir, "task-workspaces", doctors.id, child.threadId);
    mkdirSync(childFolder, { recursive: true });
    const childFile = join(childFolder, "ci_gl_journals.csv");
    writeFileSync(childFile, "branch_id,amount\n3,10\n");
    const minted = await fetch(`${url}/api/testing/internal-capability`, { method: "POST", headers: { "content-type": "application/json", "x-openmausbot-test-capability": CAPABILITY_KEY }, body: JSON.stringify({ botId: doctors.id, threadId: child.threadId, kind: "data" }) });
    const { token } = await minted.json() as { token: string };
    const loaded = await fetch(`${url}/api/internal/data/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ method: "tools/call", params: { name: "data_load", arguments: { source: childFile } } }) });
    expect((await loaded.json() as { result: { isError?: boolean } }).result.isError).toBeUndefined();
    expect((await tasksOf(asker.id)).find((task) => task.threadId === mine)?.lockedData, "not before the hand-back").toBeUndefined();

    writeFileSync(gate, "go");
    await expect.poll(async () => (await tasksOf(asker.id)).find((task) => task.threadId === mine)?.lockedData, { timeout: 60_000 })
      .toEqual([{ department: "Doctors", botId: doctors.id }]);
    const shared = await api("PUT", `/api/bots/${asker.id}/tasks/${mine}/people`, "ada", { people: [PEOPLE.eve] });
    expect([shared.status, shared.body.code]).toEqual([409, "data_share_department"]);
  } finally {
    if (server) await waitForExit(server, { signal: "SIGTERM" });
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
}, 240_000);
