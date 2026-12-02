// The governed agent platform (ported from V1) end to end on a real server in a temporary home: the owner configures a bot over HTTP,
// publishes it, and a turn of the fake Claude CLI calls the governed tools through the harness MCP proxy. Nothing here
// reaches a real model, database or account.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { defaultCapabilityConfig } from "../shared/agent-platform.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const POLICY = "Message delivery requirements.\n\nEvery outbound clinical message must be delivered within 15 minutes. Delivery success must stay above 98 percent each day.";

let home = "", base = "", log = "";
let child: ChildProcess | undefined;
const toolCalls = () => join(home, "tool-calls.json");

async function api(method: string, path: string, body?: unknown, expectOk = true) {
  const response = await fetch(`${base}${path}`, {
    method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const value = await response.json().catch(() => null) as any;
  if (expectOk) expect(response.status, `${method} ${path}: ${JSON.stringify(value)}\n${log.slice(-2000)}`).toBeLessThan(300);
  return { status: response.status, body: value };
}

async function until<T>(read: () => Promise<T | undefined | false>, what: string, timeout = 60_000): Promise<T> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n${log.slice(-3000)}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

describe("governed bots on a real server", () => {
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "omb-agent-platform-"));
    const dataDir = join(home, ".openmausbot");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(toolCalls(), "[]");
    const cli = join(home, "fake-claude.mjs");
    writeFileSync(cli, `#!/usr/bin/env node
if (process.argv[2] === "auth") { console.log(JSON.stringify({ loggedIn: true, email: "owner@example.test" })); process.exit(0); }
process.env.FAKE_CLAUDE_TOOL_CALLS_FILE = ${JSON.stringify(toolCalls())};
await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "testing", "fake-claude-cli.ts")).href)});
`, { mode: 0o755 });
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({
      language: "en",
      instances: {
        ...Object.fromEntries(["codex", "cursor", "githubCopilot", "openaiCompat", "qwen", "hermes", "pi"].map((id) => [id, { driver: "not-a-real-driver" }])),
        claude: { driver: "claudeAgent", displayName: "Fixture", config: { cli } },
      },
    }));
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: join(SERVER_DIR, ".."),
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, OMB_DATA_DIR: dataDir, OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1), OMB_DISABLE_ANNOUNCEMENTS: "1", OMB_DISABLE_MODEL_MANIFEST_FETCH: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.on("data", (chunk) => { log += chunk; });
    child.stderr?.on("data", (chunk) => { log += chunk; });
    await until(async () => {
      if (child!.exitCode !== null) throw new Error(`the server exited:\n${log}`);
      try { return (await fetch(`${base}/api/health`)).ok; } catch { return false; }
    }, "the server");
  }, 90_000);

  afterAll(async () => {
    if (child && child.exitCode === null) { child.kill("SIGTERM"); await waitForExit(child, 10_000).catch(() => child?.kill("SIGKILL")); }
    await removeTempDir(home);
  });

  it("publishes a configured bot and enforces it on the bot's own tool calls", async () => {
    // V2: no governed knowledge spaces (agent-platform/knowledge-spaces.ts), so the bot is configured with long-term
    // memory, which runs the same chain: configure, refuse a missing reference, publish, simulate, a real turn through the
    // harness MCP proxy, a refused tool and the audit.
    const { bot } = (await api("POST", "/api/bots", { name: "Policy assistant", description: "Remembers delivery policy" })).body;
    const overview = (await api("GET", "/api/agent-platform/overview")).body;
    expect(overview.bots.map(({ id }: { id: string }) => id)).toContain(bot.id);

    const config = defaultCapabilityConfig("custom");
    config.capabilities.longTermMemory = { ...config.capabilities.longTermMemory, enabled: true, access: "read_write", scopes: ["user"] };
    config.access.everyone = true;
    const missing = structuredClone(config);
    missing.capabilities.sqlKnowledge = { enabled: true, mappingSetIds: ["ms_nowhere"] };
    await api("PUT", `/api/agent-platform/bots/${bot.id}/draft`, { config: missing });
    const refused = await api("POST", `/api/agent-platform/bots/${bot.id}/publish`, {}, false);
    expect(refused.status).toBe(422);
    expect(refused.body.issues).toEqual(expect.arrayContaining([expect.objectContaining({ path: "capabilities.sqlKnowledge.mappingSetIds" })]));

    await api("PUT", `/api/agent-platform/bots/${bot.id}/draft`, { config });
    const validated = (await api("POST", `/api/agent-platform/bots/${bot.id}/validate`, {})).body;
    expect(validated.draft.issues.filter(({ level }: { level: string }) => level === "error")).toEqual([]);
    const published = (await api("POST", `/api/agent-platform/bots/${bot.id}/publish`, {})).body;
    expect(published).toMatchObject({ publishedVersion: 1, state: "active" });

    const simulated = (await api("POST", `/api/agent-platform/bots/${bot.id}/simulate`, { person: "owner" })).body;
    expect(simulated.runtimeTools).toEqual(expect.arrayContaining(["memory_save", "memory_recall"]));
    expect(simulated.runtimeTools).not.toContain("sql_query");

    writeFileSync(toolCalls(), JSON.stringify([
      { name: "memory_save", server: "platform", input: { content: POLICY.split("\n\n")[1] } },
      { name: "memory_recall", server: "platform", input: { query: "clinical messages delivered" } },
      { name: "sql_query", server: "platform", input: { sql: "SELECT Day FROM dbo.vw_DeliveryDaily" } },
    ]));
    await api("POST", `/api/bots/${bot.id}/messages`, { text: "What are our delivery requirements?", threadId: bot.threadId });
    const rows = await until(async () => {
      const found = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[];
      return found.some((row) => row.turnTerminal) ? found : undefined;
    }, "the turn to finish");
    const tools = new Map(rows.filter((row) => row.kind === "activity" && row.tool).map((row) => [row.tool.name as string, row.tool as { ok: boolean; output: string }]));
    expect(tools.get("memory_save")).toMatchObject({ ok: true });
    expect(tools.get("memory_recall")).toMatchObject({ ok: true });
    expect(tools.get("memory_recall")!.output).toMatch(/delivered within 15 minutes/);
    expect(tools.get("sql_query")).toMatchObject({ ok: false });
    expect(tools.get("sql_query")!.output).toMatch(/sql_query is not enabled for this bot/);

    const audit = (await api("GET", "/api/agent-platform/audit?limit=200")).body.events as Array<{ action: string; outcome: string }>;
    expect(audit).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "tool.call", outcome: "denied" }),
      expect.objectContaining({ action: "bot.publish", outcome: "allowed" }),
      expect.objectContaining({ action: "bot.publish", outcome: "denied" }),
    ]));

    await api("POST", `/api/agent-platform/bots/${bot.id}/state`, { state: "disabled" });
    const disabled = (await api("POST", `/api/agent-platform/bots/${bot.id}/simulate`, { person: "owner" })).body;
    expect(disabled.runtimeTools).toEqual([]);
  }, 120_000);

  // Last: it stops the server. SQLite removes the write-ahead log when the last connection to a store is closed, so a
  // log left behind means the server exited with the platform's store still open.
  it.skipIf(process.platform === "win32")("closes the platform's store as it shuts down", async () => {
    const log = join(home, ".openmausbot", "agent-platform.db-wal");
    expect(existsSync(log)).toBe(true);
    child!.kill("SIGTERM");
    await waitForExit(child!, 30_000);
    expect(child!.exitCode).toBe(0);
    expect(existsSync(log)).toBe(false);
  }, 60_000);
});
