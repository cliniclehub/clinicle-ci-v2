// E2b on a real server with a throwaway data folder (merge E1, E2, R5, R6): a clinic with Doctors (Ada, Dan) and Front
// Desk (Cy), two admins outside both (Boss, Eve), and a Doctors bot published in Settings → Bot Builder with Live SQL on
// a finance connector of Settings → Databases. No SQL Server is needed: the rule answers before anything reaches one.
// The bot's Data tools, its governed SQL tools and the SQL Agent panel answer only when everyone behind the conversation
// (the panel: the person asking) is in Doctors (an admin too, until they join); a typed DSN is refused; a conversation
// that used the data is never shared outside Doctors, even after the tier is lowered. A finance mapping set needs a second
// admin. Audit rows hold no SQL and no values (E1, E6, E7, E13, E21, E22, EK-C4).
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const CAPABILITY_KEY = "clinic-data-access-e2e-capability-0123456789";
const PASSWORD = "a long enough password";
const PEOPLE = { boss: "boss@clinic.example", eve: "eve@clinic.example", ada: "ada@clinic.example", dan: "dan@clinic.example", cy: "cy@clinic.example" } as const;
type Who = keyof typeof PEOPLE;

it.skipIf(process.platform === "win32")("E2b: finance data on a governed connector stays with its department", async () => {
  const fixture = await launchVerificationServer();
  const { dataDir, url, logPath } = fixture.info;
  let server: ChildProcess | undefined;
  const tokens: Partial<Record<Who, string>> = {};
  const api = async (method: string, path: string, as: Who | null, body?: unknown) => {
    const response = await fetch(url + path, {
      method, signal: AbortSignal.timeout(60_000),
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(as ? { authorization: `Bearer ${tokens[as]}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let parsed: any = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { raw: text }; }
    return { status: response.status, body: parsed };
  };
  const auditRows = () => {
    const dir = join(dataDir, "admin-activity");
    return existsSync(dir) ? readdirSync(dir).flatMap((file) => readFileSync(join(dir, file), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))) : [];
  };
  try {
    await waitForExit(fixture.child, { signal: "SIGTERM" });
    const people = createPeopleStore(join(dataDir, PEOPLE_FILE));
    const hash = await hashPassword(PASSWORD, { logN: 14 });
    for (const [who, role] of [["boss", "admin"], ["eve", "admin"], ["ada", "staff"], ["dan", "staff"], ["cy", "staff"]] as const) people.create({ email: PEOPLE[who], name: who, role, passwordHash: hash });
    people.close();
    writeFileSync(join(dataDir, "section-contexts.json"), JSON.stringify(sectionsFileFor(["Doctors", "Front Desk"])));
    const roles = createTeamRoles(dataDir);
    roles.set("Doctors", { members: [PEOPLE.ada, PEOPLE.dan], managers: [], access: "chat" });
    roles.set("Front Desk", { members: [PEOPLE.cy], managers: [], access: "chat" });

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

    // Settings → Databases: a finance connector (the password goes to the Vault; nothing connects yet).
    const saved = await api("POST", "/api/sqlserver-connections", "boss", { name: "erp", server: "127.0.0.1", database: "Erp", user: "reader", password: "pw-not-for-bots", tier: "finance" });
    expect([saved.status, saved.body.connection?.tier], JSON.stringify(saved.body)).toEqual([201, "finance"]);
    const connectorId = saved.body.connection.id as string;
    // R6: two active admins, so the proposer may not approve the finance mapping set; another admin does.
    const set = await api("POST", "/api/agent-platform/sql/mapping-sets", "boss", { connectorId, name: "Journals", audience: { everyone: true, teams: [], people: [] },
      definition: { domain: "Finance", objects: [{ name: "dbo.ci_gl_journals", columns: [{ name: "branch_id" }, { name: "amount" }] }] } });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    const selfApproved = await api("POST", `/api/agent-platform/sql/mapping-sets/${set.body.id}/approve`, "boss", {});
    expect([selfApproved.status, selfApproved.body.error]).toEqual([409, expect.stringContaining("another admin must approve")]);
    expect((await api("POST", `/api/agent-platform/sql/mapping-sets/${set.body.id}/approve`, "eve", {})).status).toBe(200);

    // Settings → Bot Builder: the Doctors bot gets Live SQL on it. Published in General first: refused (E2).
    const made = await api("POST", "/api/bots", "boss", { name: "Doctors bot" });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const botId = made.body.bot.id as string;
    const config = defaultCapabilityConfig("analytics");
    config.access = { everyone: true, teams: [], people: [] };
    config.capabilities.conversationMemory.enabled = false;
    config.capabilities.sqlKnowledge.mappingSetIds = [set.body.id];
    Object.assign(config.capabilities.sqlExecution, { connectorId, mappingSetIds: [set.body.id], allowedObjects: ["dbo.ci_gl_journals"] });
    expect((await api("PUT", `/api/agent-platform/bots/${botId}/draft`, "boss", { config })).status).toBe(200);
    const misplaced = await api("POST", `/api/agent-platform/bots/${botId}/publish`, "boss", {});
    expect([misplaced.status, JSON.stringify(misplaced.body.issues)]).toEqual([422, expect.stringContaining("only to a bot in a department")]);
    expect((await api("PATCH", `/api/bots/${botId}`, "boss", { section: "Doctors" })).status).toBe(200);
    const published = await api("POST", `/api/agent-platform/bots/${botId}/publish`, "boss", {});
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    // Locked now: never back to General.
    expect((await api("PATCH", `/api/bots/${botId}`, "boss", { section: null })).body).toMatchObject({ code: "data_grant_department" });

    const open = async (who: Who) => {
      const task = await api("POST", `/api/bots/${botId}/tasks`, who, { select: false });
      expect(task.status, JSON.stringify(task.body)).toBe(201);
      return task.body.task.threadId as string;
    };
    const capability = async (threadId: string, kind: "data" | "platform") => {
      const minted = await fetch(`${url}/api/testing/internal-capability`, { method: "POST", headers: { "content-type": "application/json", "x-openmausbot-test-capability": CAPABILITY_KEY }, body: JSON.stringify({ botId, threadId, kind }) });
      expect(minted.status).toBe(201);
      return (await minted.json() as { token: string }).token;
    };
    const tool = async (threadId: string) => {
      // A capability per call: minting one for the thread ends the one before it.
      const rpc = async (path: string, body: unknown, kind: "data" | "platform" = "data") => {
        const bearer = await capability(threadId, kind);
        const reply = await fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` }, body: JSON.stringify(body) });
        expect(reply.status, path).toBe(200);
        return (await reply.json() as { result: any }).result;
      };
      const call = async (name: string, args: Record<string, unknown>) => {
        const result = await rpc("/api/internal/data/mcp", { method: "tools/call", params: { name, arguments: args } });
        return { isError: result.isError === true, data: result.structuredContent as Record<string, any>, text: (result.content?.[0]?.text ?? "") as string };
      };
      const platform = async (name: string, args: Record<string, unknown>) => {
        const result = await rpc("/api/internal/platform/mcp", { method: "tools/call", params: { name, arguments: args } }, "platform");
        return { isError: result.isError === true, text: (result.content?.[0]?.text ?? "") as string };
      };
      return Object.assign(call, { list: () => rpc("/api/internal/data/mcp", { method: "tools/list", params: {} }), platform });
    };
    const adaThread = await open("ada");
    const ada = await tool(adaThread);
    const adaFolder = join(dataDir, "task-workspaces", botId, adaThread);
    mkdirSync(adaFolder, { recursive: true });
    writeFileSync(join(adaFolder, "journals.csv"), "branch_id,amount\n3,120.5\n3,80\n");

    // The model hears no source list and no connection details.
    const listed = await ada.list();
    expect(listed.instructions).toContain("database data comes only as sqlserver://NAME");
    expect(listed.instructions).not.toMatch(/clinic:|Erp|127\.0\.0\.1|finance/);

    // E6: a Doctors member's calls run. E21: a typed DSN is refused; the governed sqlserver:// path is the gate's to decide.
    expect((await ada("data_load", { source: join(adaFolder, "journals.csv"), name: "journals" })).isError).toBe(false);
    const rows = await ada("data_sql", { sql: "SELECT count(*) AS n FROM journals" });
    expect(rows.isError, rows.text).toBe(false);
    const typed = await ada("data_load", { source: "postgres://reader:pw-not-for-bots@db.internal/weller" });
    expect([typed.data.code, typed.text]).toEqual(["not_granted", expect.stringContaining("only from SQL Server connections an admin saved")]);
    const governed = await ada("data_load", { source: "sqlserver://erp" });
    expect(governed.data.code, "not the clinic refusal: main's gate decides").not.toBe("not_granted");

    // EK-C4: the conversation now carries Doctors' mark; sharing it with an admin outside Doctors is refused.
    const outside = await api("PUT", `/api/bots/${botId}/tasks/${adaThread}/people`, "ada", { people: [PEOPLE.eve] });
    expect([outside.status, outside.body.code, outside.body.errorKey, outside.body.errorParams]).toEqual([409, "data_share_department", "serverError.data.shareOutside", { name: "eve", department: "Doctors", bot: "Doctors bot" }]);

    // E7: an admin outside Doctors is refused on the Data tools, the platform's SQL tools, the Data tab and the panel.
    const bossThread = await open("boss");
    const boss = await tool(bossThread);
    const refusedTool = await boss("data_sql", { sql: "SELECT 1" });
    expect([refusedTool.data.code, refusedTool.text]).toEqual(["not_in_department", expect.stringContaining("stays in the Doctors department")]);
    for (const name of ["sql_query", "data_ask", "sql_schema"]) {
      const refused = await boss.platform(name, name === "sql_query" ? { sql: "SELECT TOP (5) amount FROM dbo.ci_gl_journals" } : name === "data_ask" ? { question: "Totals?" } : {});
      expect([refused.isError, refused.text], name).toEqual([true, expect.stringContaining("stays in the Doctors department")]);
    }
    const tab = await api("GET", `/api/bots/${botId}/data?threadId=${bossThread}`, "boss");
    expect([tab.status, tab.body.error?.code, tab.body.errorKey]).toEqual([403, "not_in_department", "serverError.data.notInDepartment"]);
    const panel = await api("POST", "/api/agent-platform/analytics/ask", "boss", { botId, question: "Journal totals?", conversationId: "panel" });
    expect([panel.status, panel.body.code, panel.body.errorKey, panel.body.errorParams]).toEqual([409, "data_department", "serverError.data.department", { bot: "Doctors bot", department: "Doctors" }]);
    const cyPanel = await api("POST", "/api/agent-platform/analytics/ask", "cy", { botId, question: "Journal totals?", conversationId: "panel" });
    expect(cyPanel.body.code).toBe("data_department");
    expect((await api("POST", "/api/agent-platform/analytics/ask", "ada", { botId, question: "Journal totals?", conversationId: "panel" })).body.code, "a member's question is not refused by the rule").not.toBe("data_department");

    // E22: a Doctors colleague may read it; once he leaves Doctors, Ada's own data calls and Data tab stop.
    expect((await api("PUT", `/api/bots/${botId}/tasks/${adaThread}/people`, "ada", { people: [PEOPLE.dan] })).status).toBe(200);
    expect((await ada("data_sql", { sql: "SELECT count(*) FROM journals" })).isError).toBe(false);
    expect((await api("PATCH", "/api/teams/Doctors/people", "boss", { remove: { members: [PEOPLE.dan] } })).status).toBe(200);
    expect((await ada("data_sql", { sql: "SELECT count(*) FROM journals" })).data.code, "E13: refused on the next call, no restart").toBe("not_in_department");
    expect((await api("GET", `/api/bots/${botId}/data?threadId=${adaThread}`, "ada")).status).toBe(403);

    // E7: once Boss joins Doctors, his own conversation's data runs.
    expect((await api("PATCH", "/api/teams/Doctors/people", "boss", { add: { members: [PEOPLE.boss] } })).status).toBe(200);
    expect((await boss("data_sql", { sql: "SELECT 1 AS one" })).isError).toBe(false);
    expect((await api("GET", `/api/bots/${botId}/data?threadId=${bossThread}`, "boss")).status).toBe(200);

    // EK-C4: with the connector lowered to general, the bot is unlocked at once, and the mark still keeps Ada's conversation inside Doctors.
    expect((await api("PUT", "/api/sqlserver-connections/erp", "boss", { server: "127.0.0.1", database: "Erp", user: "reader", tier: "general" })).body.connection?.tier).toBe("general");
    expect((await api("PATCH", `/api/bots/${botId}`, "boss", { section: null })).status, "unlocked: it may move now").toBe(200);
    const after = await api("PUT", `/api/bots/${botId}/tasks/${adaThread}/people`, "ada", { people: [PEOPLE.eve] });
    expect([after.status, after.body.code]).toEqual([409, "data_share_department"]);
    const bots = (await api("GET", "/api/bots?messages=0", "ada")).body;
    expect(JSON.stringify(bots), "the web app sees the mark on the conversation").toContain('"lockedData":[{"department":"Doctors"');

    // The audit names people, tools, counts and departments; never SQL, rows or the password.
    await expect.poll(() => auditRows().filter((row: { action: string }) => row.action.startsWith("data.")).length, { timeout: 10_000 }).toBeGreaterThanOrEqual(6);
    const data = auditRows().filter((row: { action: string }) => row.action.startsWith("data."));
    expect(data.find((row: any) => row.action === "data.query")).toMatchObject({ after: { tool: "data_sql", threadId: adaThread, tiers: ["finance"] }, actor: { email: PEOPLE.ada } });
    const refusals = data.filter((row: any) => row.action === "data.refused").map((row: any) => [row.after.reason, row.after.threadId ?? row.after.surface, row.actor.email]);
    expect(refusals).toEqual(expect.arrayContaining([["not_in_department", bossThread, PEOPLE.boss], ["not_in_department", "panel", PEOPLE.boss], ["not_in_department", "panel", PEOPLE.cy], ["not_in_department", adaThread, PEOPLE.ada]]));
    expect(refusals.filter(([, where, who]) => where === bossThread && who === PEOPLE.boss), "Data tools, three SQL tools and the Data tab").toHaveLength(5);
    expect(JSON.stringify(data)).not.toMatch(/SELECT|120\.5|pw-not-for-bots/);
    expect(readFileSync(logPath, "utf8")).not.toContain("pw-not-for-bots");
  } finally {
    if (server) await waitForExit(server, { signal: "SIGTERM" });
    rmSync(dataDir, { recursive: true, force: true });
  }
}, 240_000);
