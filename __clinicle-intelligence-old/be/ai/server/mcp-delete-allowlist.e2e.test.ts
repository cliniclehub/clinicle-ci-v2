import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

import { launchVerificationServer } from "../../../devops/scripts/agent-app/control-omb.ts";

it("deleting an MCP server takes its name out of every bot's allow-list, so a server added later under that name is not silently theirs", async () => {
  const fixture = await launchVerificationServer({ FAKE_CLAUDE_MODE: "slow" });
  const api = async (method: string, path: string, body?: unknown, expected = 200) => {
    const response = await fetch(fixture.info.url + path, {
      method, headers: { "content-type": "application/json", origin: fixture.info.url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = await response.json() as any;
    expect(response.status, `${method} ${path}: ${JSON.stringify(result).slice(0, 400)}`).toBe(expected);
    return result;
  };
  const server = { name: "imp", command: process.execPath, args: ["--version"] };
  try {
    const bot = (await api("POST", "/api/bots", { name: "Iris" }, 201)).bot;
    const open = (await api("POST", "/api/bots", { name: "Open" }, 201)).bot;
    await api("POST", "/api/mcp/servers", server, 201);
    await api("PATCH", "/api/mcp/servers/imp", { enabled: true });
    await api("PATCH", `/api/bots/${bot.id}`, { mcpServers: ["imp", "other"], toolScope: { allow: ["native:*", "mcp:imp:*", "mcp:other:*"], deny: ["mcp:imp:danger"] } });
    await api("PATCH", "/api/config", { newBotDefaults: { profile: { mcpServers: ["imp"], toolScope: { allow: ["mcp:imp:*"], deny: ["mcp:imp:danger"] } } } });
    await api("DELETE", "/api/mcp/servers/imp");
    // The tool allow entries naming it go too; a deny entry stays, as dropping it would widen access.
    expect((await api("GET", `/api/bots/${bot.id}`)).bot.toolScope).toEqual({ allow: ["native:*", "mcp:other:*"], deny: ["mcp:imp:danger"] });
    const defaults = JSON.parse(readFileSync(join(fixture.info.dataDir, "config.json"), "utf8")).newBotDefaults?.profile;
    expect(defaults, "new bots' defaults too").toMatchObject({ mcpServers: [], toolScope: { allow: [], deny: ["mcp:imp:danger"] } });
    // Only the deleted name goes; a list emptied by it stays a list (this bot was limited to named servers, and still is).
    expect((await api("GET", `/api/bots/${bot.id}`)).bot.mcpServers).toEqual(["other"]);
    await api("PATCH", `/api/bots/${open.id}`, { mcpServers: ["imp"] });
    await api("POST", "/api/mcp/servers", server, 201);
    await api("PATCH", "/api/mcp/servers/imp", { enabled: true });
    await api("DELETE", "/api/mcp/servers/imp");
    expect((await api("GET", `/api/bots/${open.id}`)).bot.mcpServers).toEqual([]);
    await api("POST", "/api/mcp/servers", server, 201);
    await api("PATCH", "/api/mcp/servers/imp", { enabled: true });
    const seen = (await api("GET", `/api/bots/${open.id}/mcp-servers`)).servers.find((s: any) => s.name === "imp");
    expect(seen).toMatchObject({ on: false });
  } finally {
    await fixture.close();
  }
}, 120_000);
