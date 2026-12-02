// E1 on a real server with a throwaway data folder: a clinic server several people sign in to (an admin, Boss, and two
// staff, Ada and Bob, on password accounts). Each conversation's Data is its own: its own DuckDB file and sheet under
// bots/<bot>/conversations/<thread>, reaching only its own folders; the Data tab names the conversation and answers only
// its readers (an admin included only as a reader); exports go to the conversation's folder and write a data.export row
// with no file name; deleting the conversation removes its Data. The bot's old per-bot sheet is left as it was (E9, E10,
// E12, E15, E27, E28).
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { launchVerificationServer, verificationServerEnvironment } from "../../../../devops/scripts/agent-app/control-omb.ts";
import { hashPassword } from "../password-hash.ts";
import { createPeopleStore, PEOPLE_FILE } from "../people-store.ts";
import { waitForExit } from "../testing/cleanup.ts";

const CAPABILITY_KEY = "clinic-data-e2e-capability-0123456789";
const PASSWORD = "a long enough password";
const PEOPLE = { boss: "boss@clinic.example", ada: "ada@clinic.example", bob: "bob@clinic.example" } as const;
type Who = keyof typeof PEOPLE;

it.skipIf(process.platform === "win32")("E1: a clinic server keeps each conversation's Data to that conversation", async () => {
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
  try {
    await waitForExit(fixture.child, { signal: "SIGTERM" });
    const people = createPeopleStore(join(dataDir, PEOPLE_FILE));
    const hash = await hashPassword(PASSWORD, { logN: 14 });
    people.create({ email: PEOPLE.boss, name: "Boss", role: "admin", passwordHash: hash });
    people.create({ email: PEOPLE.ada, name: "Ada", role: "staff", passwordHash: hash });
    people.create({ email: PEOPLE.bob, name: "Bob", role: "staff", passwordHash: hash });
    people.close();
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

    const made = await api("POST", "/api/bots", "boss", { name: "Doctors bot" });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const botId = made.body.bot.id as string;
    const open = async (who: Who) => {
      const task = await api("POST", `/api/bots/${botId}/tasks`, who, { select: false });
      expect(task.status, JSON.stringify(task.body)).toBe(201);
      return task.body.task.threadId as string;
    };
    const adaThread = await open("ada");
    const bobThread = await open("bob");
    const botDir = join(dataDir, "bots", botId);
    // What the bot held before the switch: never served, never changed (E28).
    mkdirSync(botDir, { recursive: true });
    const legacy = JSON.stringify({ version: 1, botId, cards: [{ id: "c_1", kind: "text", title: "Old shared card", text: "x", by: "bot", status: "ready", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }], sources: [], updatedAt: "2026-01-01T00:00:00.000Z", seq: 1 });
    writeFileSync(join(botDir, "sheet.json"), legacy);

    const tool = async (threadId: string) => {
      const minted = await fetch(`${url}/api/testing/internal-capability`, { method: "POST", headers: { "content-type": "application/json", "x-openmausbot-test-capability": CAPABILITY_KEY }, body: JSON.stringify({ botId, threadId, kind: "data" }) });
      expect(minted.status).toBe(201);
      const { token } = await minted.json() as { token: string };
      return async (name: string, args: Record<string, unknown>) => {
        const reply = await fetch(`${url}/api/internal/data/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ method: "tools/call", params: { name, arguments: args } }) });
        expect(reply.status).toBe(200);
        const { result } = await reply.json() as { result: { isError?: boolean; structuredContent: Record<string, any>; content: Array<{ text: string }> } };
        return { isError: result.isError === true, data: result.structuredContent, text: result.content[0]?.text ?? "" };
      };
    };
    const ada = await tool(adaThread);
    const bob = await tool(bobThread);

    // Ada loads a file from her conversation's own folder and keeps a result.
    const adaFolder = join(dataDir, "task-workspaces", botId, adaThread);
    mkdirSync(adaFolder, { recursive: true });
    writeFileSync(join(adaFolder, "visits.csv"), "patient,visits\nAda Lovelace,2\nGrace Hopper,1\n");
    const loaded = await ada("data_load", { source: join(adaFolder, "visits.csv"), name: "visits" });
    expect(loaded.isError, loaded.text).toBe(false);
    const result = await ada("data_sql", { sql: "SELECT * FROM visits" });
    expect(result.isError, result.text).toBe(false);
    const resultTable = result.data.table as string;
    const shown = await ada("data_show", { kind: "table", title: "Visits", sql: "SELECT * FROM visits" });
    expect(shown.isError, shown.text).toBe(false);
    expect(existsSync(join(botDir, "conversations", adaThread, "data.duckdb"))).toBe(true);
    expect(existsSync(join(botDir, "conversations", adaThread, "sheet.json"))).toBe(true);
    expect(existsSync(join(botDir, "data.duckdb")), "no per-bot database on a clinic server").toBe(false);

    // E9: Bob's turn on the same bot sees none of it: no table, no result, no file of Ada's folder.
    expect((await bob("data_sql", { sql: "SELECT * FROM visits" })).data.code).toBe("table_not_found");
    expect((await bob("data_sql", { sql: `SELECT * FROM ${resultTable}` })).data.code).toBe("table_not_found");
    expect((await bob("data_sql", { sql: "SHOW TABLES" })).data.rows).toEqual([]);
    expect((await bob("data_sql", { sql: `SELECT * FROM read_csv('${join(adaFolder, "visits.csv")}')` })).data.message).toMatch(/Permission Error/);
    expect((await bob("data_load", { source: join(adaFolder, "visits.csv") })).isError).toBe(true);
    expect(JSON.stringify((await bob("data_describe", {})).data)).not.toMatch(/visits|Lovelace/i);

    // The Data tab: one conversation at a time, its readers alone (an admin is not one).
    const none = await api("GET", `/api/bots/${botId}/data`, "ada");
    expect([none.status, none.body.error?.code, none.body.errorKey]).toEqual([400, "data_thread_required", "serverError.data.pickConversation"]);
    const own = await api("GET", `/api/bots/${botId}/data?threadId=${adaThread}`, "ada");
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect(own.body.sheet).toMatchObject({ botId, threadId: adaThread });
    expect(own.body.sheet.cards.map((card: { title: string }) => card.title)).toEqual(["Visits"]);
    expect(own.body.tables.map((table: { name: string }) => table.name)).toContain("visits");
    const cardId = own.body.sheet.cards[0].id as string;
    for (const who of ["bob", "boss"] as const) {
      for (const [method, path, body] of [
        ["GET", `/api/bots/${botId}/data?threadId=${adaThread}`],
        ["POST", `/api/bots/${botId}/data/page?threadId=${adaThread}`, { cardId, offset: 0, limit: 10 }],
        ["GET", `/api/bots/${botId}/data/cards/${cardId}/image?threadId=${adaThread}`],
      ] as const) {
        const refused = await api(method, path, who, body);
        expect(refused.status, `${who} ${method} ${path}`).toBe(404);
        expect(JSON.stringify(refused.body)).not.toMatch(/Lovelace|Visits/);
      }
    }
    // A local program without a session reaches no conversation's Data either (E15).
    const loopback = await api("GET", `/api/bots/${botId}/data?threadId=${adaThread}`, null);
    expect(loopback.status).not.toBe(200);
    expect(JSON.stringify(loopback.body)).not.toMatch(/Lovelace|Visits/);
    // A conversation with no Data yet: its empty tab makes no database.
    const fresh = await open("bob");
    const bobs = await api("GET", `/api/bots/${botId}/data?threadId=${fresh}`, "bob");
    expect([bobs.status, bobs.body.tables, bobs.body.sheet.cards]).toEqual([200, [], []]);
    expect(existsSync(join(botDir, "conversations", fresh))).toBe(false);

    // E10: an export lands in the conversation's folder, nowhere else, and its audit row names no file.
    const exported = await ada("data_export", { table: "visits", format: "csv", path: "lovelace-visits.csv" });
    expect(exported.isError, exported.text).toBe(false);
    expect(exported.data.path).toBe(join(adaFolder, "lovelace-visits.csv"));
    mkdirSync(join(dataDir, "Downloads"), { recursive: true });
    for (const path of [join(dataDir, "Downloads", "x.csv"), join(dataDir, "workspaces", botId, "x.csv"), join(dataDir, "task-workspaces", botId, bobThread, "x.csv")]) {
      expect((await ada("data_export", { table: "visits", format: "csv", path })).isError, path).toBe(true);
    }
    await expect.poll(() => {
      const dir = join(dataDir, "admin-activity");
      const rows = existsSync(dir) ? readdirSync(dir).flatMap((file) => readFileSync(join(dir, file), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))) : [];
      return rows.filter((row: { action: string }) => row.action === "data.export");
    }, { timeout: 10_000 }).toHaveLength(1);
    const audit = readdirSync(join(dataDir, "admin-activity")).map((file) => readFileSync(join(dataDir, "admin-activity", file), "utf8")).join("\n");
    const row = audit.split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((entry: { action: string }) => entry.action === "data.export");
    expect(row).toMatchObject({ category: "data", target: { kind: "bot", id: botId }, after: { format: "csv", threadId: adaThread }, actor: { email: PEOPLE.ada } });
    expect(JSON.stringify(row)).not.toMatch(/lovelace|visits\.csv|SELECT/i);

    // E28: the old per-bot sheet is untouched and never served.
    expect(readFileSync(join(botDir, "sheet.json"), "utf8")).toBe(legacy);
    expect(JSON.stringify(own.body)).not.toContain("Old shared card");

    // E27: deleting Ada's conversation removes its Data.
    const deleted = await api("POST", `/api/bots/${botId}/tasks/delete`, "ada", { threadIds: [adaThread] });
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    await expect.poll(() => existsSync(join(botDir, "conversations", adaThread)), { timeout: 10_000 }).toBe(false);
  } finally {
    if (server) await waitForExit(server, { signal: "SIGTERM" });
    rmSync(dataDir, { recursive: true, force: true });
  }
}, 180_000);
