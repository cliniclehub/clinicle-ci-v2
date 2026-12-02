// The internal MCP route's client of the app, against a stand-in for the app on a Unix socket: what is signed and
// sent, that no secret this server keeps crosses, the caps, and how every reply is read.
import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { addHeldSecretScrubber } from "../redact.ts";
import { PYTHON_APP_BAD_REPLY, PYTHON_APP_TIMEOUT, PYTHON_APP_UNAVAILABLE } from "./forward.ts";
import { activeGroups, platformWriterOf, PYTHON_ROUTE_GROUPS } from "./groups.ts";
import { createPythonApp } from "./index.ts";
import { SERVICE_AUTH } from "./internal-call.ts";
import { createPlatformMcpClient, holdsHeldSecret, PLATFORM_MCP_BODY_MAX, PLATFORM_MCP_HELD_SECRET, PLATFORM_MCP_PATH, PLATFORM_MCP_REPLY_MAX, PLATFORM_MCP_TOO_LARGE,
  type PlatformToolCall } from "./platform-mcp.ts";
import { PRINCIPAL_HEADER, signInternalPrincipal, type PrincipalClaims } from "./principal.ts";
import type { PythonAppStatus } from "./sidecar.ts";

const servers: Server[] = [];
const cleanup: Array<() => void> = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => { server.close(done); server.closeAllConnections(); })));
  for (const done of cleanup.splice(0)) done();
});

interface Seen { path: string; method: string; headers: IncomingMessage["headers"]; claims: PrincipalClaims; raw: Buffer; macOk: boolean }
const TURN = { botId: "orchestrator", threadId: "t-1", generation: "g-1" };
const ALICE = { workspaceId: "ws_1", kind: "person" as const, id: "p:alice@clinic.test", email: "alice@clinic.test", admin: false };
const LIST: PlatformToolCall = { turn: TURN, principal: ALICE, method: "tools/list" };
const CALL: PlatformToolCall = { turn: TURN, principal: ALICE, method: "tools/call", params: { name: "conversation_context", arguments: { limit: 2 } } };
const TEXT = { content: [{ type: "text", text: "Synthetic" }] };
const TOOL = { name: "sql_query", description: "Synthetic", inputSchema: { type: "object", properties: {} } };

async function subject(answer: (seen: Seen, res: ServerResponse) => void, options: { status?: () => PythonAppStatus } = {}) {
  const dir = mkdtempSync("/tmp/omb-pm-client-");
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const key = randomBytes(32);
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const [version, payload, mac] = String(req.headers[PRINCIPAL_HEADER]).split(".");
      const macOk = version === "s1" && createHmac("sha256", key).update(`s1.${payload}`, "ascii").digest("base64url") === mac;
      const claims = JSON.parse(Buffer.from(payload!, "base64url").toString("utf8")) as PrincipalClaims;
      const one = { path: req.url ?? "", method: req.method ?? "", headers: req.headers, claims, raw: Buffer.concat(chunks), macOk };
      seen.push(one);
      answer(one, res);
    });
  });
  servers.push(server);
  const socketPath = join(dir, "app.sock");
  await new Promise<void>((done) => server.listen(socketPath, done));
  const sidecar = { status: options.status ?? (() => "ready" as const), socketPath: () => socketPath, signInternal: (claims: PrincipalClaims) => signInternalPrincipal(key, claims) };
  return { client: createPlatformMcpClient({ sidecar, timeoutMs: 400 }), sidecar, seen };
}

const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => (_seen: Seen, res: ServerResponse) => {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), ...headers });
  res.end(text);
};

describe("a governed tool call sent to the app", () => {
  it("says who it is for in the signed claims, under this server's own principal, and sends only what the model sent", async () => {
    const { client, seen } = await subject(reply(200, { result: TEXT }));
    // What else the caller's objects carry is not signed or sent.
    const turn = { ...TURN, token: "Synthetic-capability-token" };
    const principal = { ...ALICE, platformOwner: true as const, organizationOwner: true as const, sessionId: "Synthetic-session" };
    expect(await client.call({ ...CALL, turn, principal, run: "run_1" })).toEqual({ result: TEXT });
    const one = seen[0]!;
    expect([one.method, one.path, one.macOk]).toEqual(["POST", PLATFORM_MCP_PATH, true]);
    expect(one.claims).toEqual({ rid: one.headers["x-request-id"], iat: expect.any(Number), method: "POST", path: PLATFORM_MCP_PATH, auth: SERVICE_AUTH,
      ctx: { turn: TURN, principal: { ...ALICE, platformOwner: true, organizationOwner: true }, run: "run_1" } });
    expect(JSON.parse(one.raw.toString("utf8"))).toEqual({ method: "tools/call", params: CALL.params });
    expect(Number(one.headers["content-length"])).toBe(one.raw.length);
    expect(one.headers.authorization).toBeUndefined();
    expect(JSON.stringify([one.headers, one.claims, one.raw.toString("utf8")])).not.toMatch(/Synthetic-capability-token|Synthetic-session/u);
  });

  it("keeps identity apart from the body: a body naming another turn or person changes no claim", async () => {
    const { client, seen } = await subject(reply(200, { result: TEXT }));
    const params = { name: "conversation_context", turn: { botId: "other" }, principal: { ...ALICE, admin: true }, run: "run_forged" };
    await client.call({ ...CALL, params });
    expect(seen[0]!.claims.ctx).toEqual({ turn: TURN, principal: ALICE });
    expect(JSON.parse(seen[0]!.raw.toString("utf8"))).toEqual({ method: "tools/call", params });
  });

  it("sends tools/list no parameters", async () => {
    const { client, seen } = await subject(reply(200, { result: { tools: [TOOL] } }));
    expect(await client.call({ ...LIST, params: { cursor: "Synthetic" } })).toEqual({ result: { tools: [TOOL] } });
    expect(JSON.parse(seen[0]!.raw.toString("utf8"))).toEqual({ method: "tools/list" });
  });

  it("does not send a call that holds a secret this server keeps, however it is written", async () => {
    const secret = 'Synthetic"held\\pass-9';
    cleanup.push(addHeldSecretScrubber((text) => text.split(secret).join("[held]").split("555123").join("[held]")));
    const { client, seen } = await subject(reply(200, { result: TEXT }));
    const refused = { result: { content: [{ type: "text", text: PLATFORM_MCP_HELD_SECRET }], isError: true } };
    const cases: unknown[] = [
      { name: "memory_save", arguments: { content: `the password is ${secret}` } },
      { name: "memory_save", arguments: { [secret]: "x" } },
      { name: "memory_save", arguments: JSON.stringify({ content: secret }) },
      { name: "start_workflow", arguments: { goal: "g", steps: JSON.stringify([{ input: { sql: secret } }]) } },
      { name: "memory_save", arguments: JSON.stringify(JSON.stringify({ content: secret })) },
      { name: "memory_save", arguments: { content: ["a", { deep: [secret] }] } },
      { name: "memory_save", arguments: { code: 555123 } },
      { name: secret },
      secret,
    ];
    for (const params of cases) expect(await client.call({ ...CALL, params }), JSON.stringify(params)).toEqual(refused);
    expect(seen).toHaveLength(0);
    // Without it the call goes; tools/list sends no parameters, so there is nothing to hold back.
    expect(await client.call(CALL)).toEqual({ result: TEXT });
    expect(await client.call({ ...LIST, params: { secret } })).toMatchObject({ failed: 502 });
    expect(seen).toHaveLength(2);
    expect(seen.map(({ raw }) => raw.toString("utf8")).join()).not.toContain("held");
    // Values and keys are looked at, however deep; array positions are not keys.
    expect(holdsHeldSecret(Array.from({ length: 200_000 }, () => 0))).toBe(false);
    expect(holdsHeldSecret(["a"], (text) => text.split("\u0000").includes("0"))).toBe(false);
  });

  it("sends nothing when the held secrets cannot be looked for", async () => {
    const { sidecar, seen } = await subject(reply(200, { result: TEXT }));
    const client = createPlatformMcpClient({ sidecar, held: () => { throw new Error("no scrubber"); } });
    await expect(client.call(CALL)).rejects.toThrow("no scrubber");
    expect(seen).toHaveLength(0);
  });

  it("never sends a body longer than the app reads", async () => {
    const { client, seen } = await subject(reply(200, { result: TEXT }));
    const length = (n: number) => Buffer.byteLength(JSON.stringify({ method: "tools/call", params: { name: "x".repeat(n) } }));
    const fits = PLATFORM_MCP_BODY_MAX - length(0);
    expect(await client.call({ ...CALL, params: { name: "x".repeat(fits) } })).toEqual({ result: TEXT });
    expect(seen[0]!.raw.length).toBe(PLATFORM_MCP_BODY_MAX);
    expect(await client.call({ ...CALL, params: { name: "x".repeat(fits + 1) } })).toEqual({ failed: 413, error: PLATFORM_MCP_TOO_LARGE, unstarted: true });
    let deep: unknown = "x";
    for (let i = 0; i < 100_000; i += 1) deep = [deep];
    expect(await client.call({ ...CALL, params: deep })).toEqual({ failed: 413, error: PLATFORM_MCP_TOO_LARGE, unstarted: true });
    expect(seen).toHaveLength(1);
  });

  it("passes on only an MCP result of the call's method, over this platform's tools", async () => {
    const bad: Array<[PlatformToolCall, unknown]> = [
      [CALL, { result: { content: [{ type: "image", data: "x" }] } }],
      [CALL, { result: { content: [{ type: "text", text: 4 }] } }],
      [CALL, { result: { content: [{ type: "text", text: "x", annotations: {} }] } }],
      [CALL, { result: { content: [], isError: false } }],
      [CALL, { result: { content: [], structuredContent: {} } }],
      [CALL, { result: { tools: [] } }],
      [CALL, { result: TEXT, extra: 1 }],
      [CALL, {}],
      [CALL, []],
      [CALL, TEXT],
      [LIST, { result: TEXT }],
      [LIST, { result: { tools: [{ ...TOOL, name: "run_python" }] } }],
      [LIST, { result: { tools: [{ ...TOOL, name: "constructor" }] } }],
      [LIST, { result: { tools: [{ ...TOOL, inputSchema: [] }] } }],
      [LIST, { result: { tools: [{ ...TOOL, annotations: { readOnlyHint: true } }] } }],
      [LIST, { result: { tools: [TOOL], nextCursor: "x" } }],
    ];
    for (const [call, body] of bad) {
      const { client } = await subject(reply(200, body));
      expect(await client.call(call), JSON.stringify(body)).toEqual({ failed: 502, error: PYTHON_APP_BAD_REPLY });
    }
    for (const [call, body] of [[CALL, { result: { content: [], isError: true } }], [LIST, { result: { tools: [] } }]] as const) {
      const { client } = await subject(reply(200, body));
      expect(await client.call(call)).toEqual(body);
    }
  });

  it("says whether the app can have run a call it did not answer", async () => {
    const unread = { failed: 502, error: PYTHON_APP_BAD_REPLY };
    for (const status of [400, 401, 403, 404, 411, 413, 501]) {
      const { client } = await subject(reply(status, { error: "no" }));
      expect(await client.call(CALL), String(status)).toEqual({ ...unread, unstarted: true });
    }
    for (const status of [201, 500, 502, 503]) {
      const { client } = await subject(reply(status, { result: TEXT }));
      expect(await client.call(CALL), String(status)).toEqual(unread);
    }
    const notJson = await subject(reply(200, "<html>"));
    expect(await notJson.client.call(CALL)).toEqual(unread);
    const long = await subject(reply(200, { result: TEXT }, { "content-length": String(PLATFORM_MCP_REPLY_MAX + 1) }));
    expect(await long.client.call(CALL)).toEqual(unread);
    const silent = await subject(() => {});
    expect(await silent.client.call(CALL)).toEqual({ failed: 504, error: PYTHON_APP_TIMEOUT });
    const down = await subject(reply(200, { result: TEXT }), { status: () => "starting" });
    expect(await down.client.call(CALL)).toEqual({ failed: 503, error: PYTHON_APP_UNAVAILABLE, unstarted: true });
    expect(down.seen).toHaveLength(0);
    const gone = createPlatformMcpClient({ sidecar: { status: () => "ready", socketPath: () => "/tmp/omb-pm-no-such.sock", signInternal: () => "s1.x.y" } });
    expect(await gone.call(CALL)).toEqual({ failed: 503, error: PYTHON_APP_UNAVAILABLE, unstarted: true });
  });
});

describe("whether any call goes to the app", () => {
  it("does not with the app off, and no route group that exists makes the app the platform's writer", async () => {
    const app = createPythonApp({ dataDir: "/tmp/omb-pm-off", env: {} });
    expect([app.platformMcp, app.platformWriter]).toEqual([null, "here"]);
    await app.close();
    const every = activeGroups([...PYTHON_ROUTE_GROUPS.map(({ name }) => name), "platform-read", "platform-write", "platform-mcp", "platform-tick"]);
    // "platform-read" is Slice 5d's group; the rest name none.
    expect(every.unknown).toEqual(["platform-write", "platform-mcp", "platform-tick"]);
    expect(platformWriterOf(every.groups)).toBe("here");
    for (const group of every.groups) expect(group.matches("POST", "/api/internal/platform/mcp"), group.name).toBe(false);
  });
});
