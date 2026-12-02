// The agent platform's writer RPC and its ticks, against a stand-in for the app on a Unix socket: what is signed and
// sent, which request is held in flight while the app may ask about it, the caps, and how every reply is read.
import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { PYTHON_APP_BAD_REPLY, PYTHON_APP_TIMEOUT, PYTHON_APP_UNAVAILABLE } from "./forward.ts";
import { PLATFORM_TICK_GROUP } from "./groups.ts";
import type { InflightRequest } from "./host.ts";
import { SERVICE_AUTH } from "./internal-call.ts";
import { createPlatformTicks, PLATFORM_TICK_BODY_MAX, PLATFORM_TICK_REPLY_MAX } from "./platform-ticks.ts";
import { createPlatformWriterClient, PLATFORM_WRITE_BODY_MAX, PLATFORM_WRITE_REPLY_MAX, platformWriteBody, PlatformWriterUnreachable } from "./platform-writer.ts";
import { PRINCIPAL_HEADER, signInternalPrincipal, type PrincipalClaims } from "./principal.ts";
import type { PythonAppStatus } from "./sidecar.ts";

const servers: Server[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => { server.close(done); server.closeAllConnections(); })));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Seen { path: string; headers: IncomingMessage["headers"]; claims: PrincipalClaims; raw: Buffer; inflight: InflightRequest | undefined; macOk: boolean }
const ACTOR = { workspaceId: "ws_1", kind: "system" as const, id: "system:member-left", email: null, admin: false };
const ROW = { at: 1, actor: "a@x.test", action: "delegation", targetKind: "bot", targetId: "b-2", outcome: "denied" as const, detail: {} };

async function subject(answer: (seen: Seen, res: ServerResponse) => void, options: { status?: () => PythonAppStatus; pid?: () => number | null } = {}) {
  const dir = mkdtempSync("/tmp/omb-pw-client-");
  dirs.push(dir);
  const key = randomBytes(32);
  const inflight = new Map<string, InflightRequest>();
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const principal = String(req.headers[PRINCIPAL_HEADER]);
      const [version, payload, mac] = principal.split(".");
      const macOk = version === "s1" && createHmac("sha256", key).update(`s1.${payload}`, "ascii").digest("base64url") === mac;
      const claims = JSON.parse(Buffer.from(payload!, "base64url").toString("utf8")) as PrincipalClaims;
      const one = { path: req.url ?? "", headers: req.headers, claims, raw: Buffer.concat(chunks), inflight: inflight.get(String(req.headers["x-request-id"])), macOk };
      seen.push(one);
      answer(one, res);
    });
  });
  servers.push(server);
  const socketPath = join(dir, "app.sock");
  await new Promise<void>((done) => server.listen(socketPath, done));
  const sidecar = {
    status: options.status ?? (() => "ready" as const), socketPath: () => socketPath, signInternal: (claims: PrincipalClaims) => signInternalPrincipal(key, claims),
    whenReady: async () => true, pid: options.pid ?? (() => 41),
  };
  return { client: createPlatformWriterClient({ sidecar, timeoutMs: 400 }), sidecar, seen, inflight };
}

const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => (_seen: Seen, res: ServerResponse) => {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), ...headers });
  res.end(text);
};

describe("the writer RPC", () => {
  it("sends each write as JSON of its typed values, under this server's own principal, holding no request in flight", async () => {
    const { client, seen } = await subject(reply(200, { ok: true }));
    await client.forgetBot("b-1");
    await client.sqlAgentDraft({ bot: "b-2", config: { botType: "analytics" } as never, actor: ACTOR, note: "Created" });
    await client.personLeft("gone@x.test", ACTOR);
    await client.audit(ROW);
    expect(await client.saveConnector({ connector: "sc_1", input: { name: "clinic" }, credentialRef: "v_1", actor: ACTOR })).toBeNull();
    expect(seen.map(({ path }) => path)).toEqual(["forget-bot", "sql-agent-draft", "person-left", "audit", "save-connector"].map((op) => `/internal/platform-write/${op}`));
    expect(seen.map(({ raw }) => JSON.parse(raw.toString("utf8")))).toEqual([
      { bot: "b-1" }, { bot: "b-2", config: { botType: "analytics" }, actor: ACTOR, note: "Created" }, { email: "gone@x.test", actor: ACTOR }, { row: ROW },
      { connector: "sc_1", input: { name: "clinic" }, credentialRef: "v_1", actor: ACTOR },
    ]);
    for (const one of seen) {
      expect(one.macOk).toBe(true);
      expect(one.claims).toMatchObject({ method: "POST", path: one.path, auth: SERVICE_AUTH });
      expect(one.headers["content-type"]).toBe("application/json");
      expect(Number(one.headers["content-length"])).toBe(one.raw.length);
      expect(one.inflight).toBeUndefined();
    }
  });

  it("never sends a password, and never a body longer than the app reads", async () => {
    const { client, seen } = await subject(reply(200, { ok: true }));
    await expect(client.saveConnector({ connector: "sc_1", input: { name: "clinic", password: "Synthetic-pass" }, credentialRef: null, actor: ACTOR })).rejects.toThrow(/never sent/u);
    const fits = { ...ROW, detail: { n: "" } };
    fits.detail.n = "x".repeat(PLATFORM_WRITE_BODY_MAX - platformWriteBody({ row: fits })!.length);
    expect(platformWriteBody({ row: fits })!.length).toBe(PLATFORM_WRITE_BODY_MAX);
    await client.audit(fits);
    const over = { ...fits, detail: { n: `${fits.detail.n}x` } };
    expect(platformWriteBody({ row: over })).toBeNull();
    const refused = await client.audit(over).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(PlatformWriterUnreachable);
    expect((refused as PlatformWriterUnreachable).failure.failed).toBe("too-large");
    expect(seen).toHaveLength(1);
    expect(JSON.stringify(seen.map(({ raw }) => raw.toString()))).not.toContain("Synthetic-pass");
  });

  it("takes only a 200 {ok: true}, or a save's refusal, and reads no more than its cap", async () => {
    const bad = [
      reply(403, { error: "this app is not the agent platform's writer" }), reply(501, { error: "not yet" }), reply(200, { ok: false }), reply(200, { ok: true, more: 1 }),
      reply(200, []), reply(200, "not json"), reply(200, { ok: "true" }), reply(503, { ok: true }),
      reply(200, { ok: true, pad: "x".repeat(PLATFORM_WRITE_REPLY_MAX) }),
      (_seen: Seen, res: ServerResponse) => { res.writeHead(200, { "content-type": "application/json", "content-length": "1000" }); res.write("{\"ok\":"); res.destroy(); },
      (_seen: Seen, res: ServerResponse) => { res.writeHead(200, { "content-type": "application/json", "content-length": String(PLATFORM_WRITE_REPLY_MAX + 1) }); res.write("{"); },
    ];
    for (const [index, answer] of bad.entries()) {
      const { client } = await subject(answer);
      const failed = await client.forgetBot("b-1").catch((error: unknown) => error);
      expect(failed, String(index)).toBeInstanceOf(PlatformWriterUnreachable);
      expect((failed as PlatformWriterUnreachable).failure, String(index)).toEqual({ failed: 502, error: PYTHON_APP_BAD_REPLY });
    }
    const refusal = { status: 409, error: "Another connection is already named clinic.", issues: [{ path: "slug", message: "taken" }, { path: 1 }] };
    const { client } = await subject(reply(200, { refused: refusal }));
    expect(await client.saveConnector({ connector: "sc_1", input: { name: "clinic" }, credentialRef: "v", actor: ACTOR })).toEqual({ ...refusal, issues: [{ path: "slug", message: "taken" }] });
    const odd = await subject(reply(200, { refused: { status: "409", error: "x" } }));
    await expect(odd.client.saveConnector({ connector: "sc_1", input: {}, credentialRef: null, actor: ACTOR })).rejects.toBeInstanceOf(PlatformWriterUnreachable);
  });

  it("is unreachable while no app is ready, and when it is too slow", async () => {
    const down = await subject(reply(200, { ok: true }), { status: () => "starting" });
    expect(((await down.client.forgetBot("b").catch((error: unknown) => error)) as PlatformWriterUnreachable).failure).toEqual({ failed: 503, error: PYTHON_APP_UNAVAILABLE });
    expect(down.seen).toEqual([]);
    const slow = await subject(() => {});
    expect(((await slow.client.forgetBot("b").catch((error: unknown) => error)) as PlatformWriterUnreachable).failure).toEqual({ failed: 504, error: PYTHON_APP_TIMEOUT });
  });
});

describe("the ticks", () => {
  it("are never sent while this server writes the store", async () => {
    const { sidecar, seen, inflight } = await subject(reply(200, { ok: true }));
    const ticks = createPlatformTicks({ writer: "here", sidecar, inflight, everyMs: { work: 5, semantic: 5 } });
    ticks.start();
    expect(await ticks.tick("start")).toEqual({ ran: false, reason: "here" });
    await new Promise((done) => setTimeout(done, 40));
    ticks.stop();
    expect(seen).toEqual([]);
  });

  it("start each app that becomes ready first, hold each tick in flight while it runs, and let it go after", async () => {
    let pid = 41;
    const { sidecar, seen, inflight } = await subject(reply(200, { ok: true }), { pid: () => pid });
    const ticks = createPlatformTicks({ writer: "app", sidecar, inflight, startFields: () => ({ auditRetentionDays: 180 }) });
    expect(await ticks.tick("work")).toEqual({ ran: false, reason: "not started" });
    expect(await ticks.tick("start", { auditRetentionDays: 180 })).toEqual({ ran: true, more: false });
    expect(await ticks.tick("work")).toEqual({ ran: true, more: false });
    expect(await ticks.tick("audit-prune", { days: 30 })).toEqual({ ran: true, more: false });
    pid = 42;
    expect(await ticks.tick("memory-sweep")).toEqual({ ran: false, reason: "not started" });
    expect(seen.map(({ path, raw }) => [path, JSON.parse(raw.toString())])).toEqual([
      ["/internal/platform-tick/start", { auditRetentionDays: 180 }], ["/internal/platform-tick/work", {}], ["/internal/platform-tick/audit-prune", { days: 30 }],
    ]);
    for (const one of seen) {
      expect(one.macOk).toBe(true);
      expect(one.inflight).toEqual({ auth: SERVICE_AUTH, path: one.path, method: "POST", group: PLATFORM_TICK_GROUP });
    }
    expect(inflight.size).toBe(0);
  });

  it("run one of a kind at a time, again soon when the app says there is more, and on their timers", async () => {
    let answers = 0;
    const { sidecar, seen, inflight } = await subject((one, res) => {
      if (one.path.endsWith("/start")) return reply(200, { ok: true })(one, res);
      answers += 1;
      setTimeout(() => reply(200, { ok: true, more: answers === 1 })(one, res), 30);
    });
    const ticks = createPlatformTicks({ writer: "app", sidecar, inflight, everyMs: { work: 10_000, semantic: 10_000 }, moreMs: 5 });
    await ticks.tick("start");
    const [first, second] = await Promise.all([ticks.tick("work"), ticks.tick("work")]);
    expect(first).toEqual({ ran: true, more: true });
    expect(second).toEqual({ ran: false, reason: "busy" });
    await expect.poll(() => seen.filter(({ path }) => path.endsWith("/work")).length, { timeout: 5_000 }).toBe(2);
    ticks.stop();
    const timed = await subject(reply(200, { ok: true }));
    const onTimers = createPlatformTicks({ writer: "app", sidecar: timed.sidecar, inflight: timed.inflight, everyMs: { work: 10, semantic: 15 } });
    onTimers.start();
    const paths = () => timed.seen.map(({ path }) => path);
    await expect.poll(() => ["work", "semantic"].every((kind) => paths().includes(`/internal/platform-tick/${kind}`)), { timeout: 5_000 }).toBe(true);
    onTimers.stop();
    expect(paths()[0]).toBe("/internal/platform-tick/start");
    expect(paths().filter((path) => path.endsWith("/start"))).toHaveLength(1);
  });

  it("send nothing more after stop(), not even what a tick in flight then says there is more of, until started again", async () => {
    const { sidecar, seen, inflight } = await subject((one, res) => {
      if (one.path.endsWith("/start")) return reply(200, { ok: true })(one, res);
      setTimeout(() => reply(200, { ok: true, more: true })(one, res), 40);
    });
    const ticks = createPlatformTicks({ writer: "app", sidecar, inflight, everyMs: { work: 15, semantic: 100_000 }, moreMs: 5 });
    ticks.start();
    const works = () => seen.filter(({ path }) => path.endsWith("/work")).length;
    await expect.poll(works, { timeout: 5_000 }).toBeGreaterThan(0);
    ticks.stop();
    // The tick in flight answers "more" after stop(): it is not sent again, nor is any timed one.
    await new Promise((done) => setTimeout(done, 250));
    const atRest = works();
    await new Promise((done) => setTimeout(done, 250));
    expect(works()).toBe(atRest);
    ticks.start();
    await expect.poll(works, { timeout: 5_000 }).toBeGreaterThan(atRest);
    ticks.stop();
  });

  it("send no tick after stop(), not index.ts's own nor a timed one whose start tick was in flight, until started again (G)", async () => {
    const { sidecar, seen, inflight } = await subject((one, res) => {
      if (one.path.endsWith("/start")) { setTimeout(() => reply(200, { ok: true })(one, res), 80); return; }
      reply(200, { ok: true })(one, res);
    });
    const ticks = createPlatformTicks({ writer: "app", sidecar, inflight, everyMs: { work: 10, semantic: 100_000 } });
    const paths = () => seen.map(({ path }) => path);
    ticks.start();
    await expect.poll(paths, { timeout: 5_000 }).toEqual(["/internal/platform-tick/start"]);
    ticks.stop();
    await new Promise((done) => setTimeout(done, 250));
    expect(paths()).toEqual(["/internal/platform-tick/start"]);
    for (const kind of ["memory-sweep", "audit-prune", "work", "start"] as const) expect(await ticks.tick(kind), kind).toEqual({ ran: false, reason: "stopped" });
    expect(paths()).toEqual(["/internal/platform-tick/start"]);
    expect(inflight.size).toBe(0);
    ticks.start();
    await expect.poll(() => paths().includes("/internal/platform-tick/work"), { timeout: 5_000 }).toBe(true);
    expect(await ticks.tick("memory-sweep")).toEqual({ ran: true, more: false });
    ticks.stop();
  });

  it("take only a 200 {ok: true, more?}, and send no body longer than the app reads", async () => {
    for (const body of [{ ok: true, more: "yes" }, { ok: true, extra: 1 }, { ok: false }, [], { ok: true, pad: "x".repeat(PLATFORM_TICK_REPLY_MAX) }]) {
      const { sidecar, inflight } = await subject(reply(200, body));
      const ticks = createPlatformTicks({ writer: "app", sidecar, inflight });
      expect(await ticks.tick("start"), JSON.stringify(body).slice(0, 40)).toEqual({ failed: 502, error: PYTHON_APP_BAD_REPLY });
      expect(inflight.size).toBe(0);
    }
    const { sidecar, inflight, seen } = await subject(reply(200, { ok: true }));
    const ticks = createPlatformTicks({ writer: "app", sidecar, inflight });
    await expect(ticks.tick("start", { pad: "x".repeat(PLATFORM_TICK_BODY_MAX) })).rejects.toThrow(/longer than the app reads/u);
    expect(seen).toEqual([]);
  });
});
