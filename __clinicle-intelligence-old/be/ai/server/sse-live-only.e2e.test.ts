// Slice 9a, T7: what test_sse_contract.py cannot reach. A screen frame needs a computer, so a stub plays the cloud
// computer's relay: `?screens=off`, and the screen frame's place in a replay, are pinned on a real server. The power frame
// (a Cloud home going to sleep) is pinned on the modules the server builds its stream from, as is what backpressure drops.
// Unpinned: backpressure on a real socket dropping a screen frame, and a power frame sent by a real Cloud home.
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ReplayBuffer } from "./host/sse-replay.ts";
import { deliverSseFrame } from "./sse-fanout.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const FAKE_CLAUDE = join(ROOT, "be/ai/server/testing/fake-claude-cli.ts");
const TOKEN = "box_omb_synthetic";
const FRAME = Buffer.from("a made-up screen picture");

describe("screen frames on the event stream", () => {
  let home = "";
  let base = "";
  let child: ChildProcess | null = null;
  let output = "";
  let relay: Server;
  const open: SseRecorder[] = [];

  const api = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(base + path, {
      method, headers: { "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const answer = (await response.json().catch(() => null)) as any;
    expect(response.status, `${method} ${path}: ${JSON.stringify(answer)}`).toBeLessThan(400);
    return answer;
  };
  const stream = async (query = "") => {
    const recorder = await openSse(`${base}/api/events${query}`);
    open.push(recorder);
    await recorder.until((frame) => frame.kind === "hello");
    return recorder;
  };
  async function until(read: () => boolean | Promise<boolean>, what: string, ms = 40_000): Promise<void> {
    const end = Date.now() + ms;
    while (!(await read())) {
      if (Date.now() >= end) throw new Error(`timed out waiting for ${what}\n${output.slice(-4000)}`);
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
  }

  beforeAll(async () => {
    const box = { id: "bx_33456789", state: "ready", name: "" };
    let made = false;
    relay = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        const path = new URL(req.url ?? "/", "http://relay.test").pathname.replace(/^\/relay\/api\/box\/v1/, "");
        const send = (status: number, payload: unknown) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(payload));
        };
        const picture = () => {
          res.writeHead(200, { "content-type": "image/jpeg", "content-length": String(FRAME.length) });
          res.end(FRAME);
        };
        if (path.startsWith("/sandbox/")) return picture();
        if (path === "/boxes" && req.method === "GET") return send(200, { ok: true, boxes: made ? [box] : [], pageInfo: { nextCursor: null } });
        if (path === "/boxes") { made = true; return send(201, { ok: true, box }); }
        if (path.endsWith("/desktop")) return send(200, { desktopUrl: "https://desktop.invalid/" });
        if (path.endsWith("/commands")) return send(200, { exitCode: 0, stdout: "captured", stderr: "" });
        if (path.endsWith("/artifacts")) return picture();
        if (path.endsWith("-url")) {
          return send(200, { ok: true, url: `http://${req.headers.host}/sandbox/get`, method: "GET", path: JSON.parse(raw).path, expiresAt: new Date(Date.now() + 300_000).toISOString() });
        }
        if (req.method === "PATCH") box.name = JSON.parse(raw).name;
        send(200, { ok: true, box });
      });
    });
    await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
    const relayBase = `http://127.0.0.1:${(relay.address() as { port: number }).port}/relay/api/box/v1`;

    home = mkdtempSync(join(tmpdir(), "omb-sse-screens-"));
    const data = join(home, "data");
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "config.json"), JSON.stringify({ instances: { claude: {
      driver: "claudeAgent", config: { cli: FAKE_CLAUDE },
      // The turn stays open until the finish file appears.
      environment: { FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_DUMP: join(home, "dump.json"), FAKE_CLAUDE_SLOW_FINISH_GATE: join(home, "finish") },
    } } }));
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, [join(ROOT, "be/ai/server/index.ts")], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        HOME: home, USERPROFILE: home, OMB_DATA_DIR: data, TEMP: home, TMP: home, TMPDIR: home,
        OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1),
        OMB_BOAT_API: relayBase, OMB_CLOUD_BOAT_URL: relayBase, OMB_CLOUD_BOAT_TOKEN: TOKEN,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.on("data", (chunk) => { output += chunk; });
    child.stderr?.on("data", (chunk) => { output += chunk; });
    await until(async () => {
      if (child!.exitCode !== null) throw new Error(`the server exited:\n${output}`);
      try { return (await fetch(`${base}/api/health`)).ok; } catch { return false; }
    }, "the server");
  }, 60_000);

  afterAll(async () => {
    for (const recorder of open) recorder.close();
    if (child) await waitForExit(child, { signal: "SIGTERM" });
    if (relay) await new Promise<void>((resolve) => { relay.closeAllConnections(); relay.close(() => resolve()); });
    if (home) await removeTempDir(home);
  });

  it("sends none to ?screens=off, and a replay keeps a screen frame's number but never the frame", async () => {
    const { bot } = await api("POST", "/api/bots", { name: "Watcher" });
    await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "claude", model: "claude-sonnet-5" }, browser: false, computer: "cloud" });
    const watching = await stream();
    const without = await stream("?screens=off");
    const cursor: string = watching.frames[0].cursor;

    await api("POST", `/api/bots/${bot.id}/messages`, { text: "Look at the screen" });
    const dump = join(home, "dump.json");
    let sent: any;
    await until(() => {
      if (!existsSync(dump)) return false;
      try { sent = JSON.parse(readFileSync(dump, "utf8")); return true; } catch { return false; }
    }, "the turn");
    // The first computer call claims the computer, and the claim starts the screen poller.
    const env = sent.mcpConfig.mcpServers.computer.env;
    await api("POST", "/api/internal/computer/mcp", { method: "tools/call", params: { name: "screenshot", arguments: {} } },
      { authorization: `Bearer ${env.OMB_MCP_TOKEN_COMPUTER}` });
    const screen = await watching.until((frame) => frame.kind === "screen", 40_000);

    writeFileSync(join(home, "finish"), "finish");
    await until(async () => (await api("GET", "/api/bots?messages=0")).bots.find((one: any) => one.id === bot.id).busy === false, "the end of the turn");
    // A last change, so every stream can be seen to have got past the screen frame.
    await api("PATCH", `/api/bots/${bot.id}`, { title: "seen" });
    const done = (frame: any) => frame.kind === "bot" && frame.bot.title === "seen";
    await watching.until(done);
    await without.until(done);

    const numbered = (recorder: SseRecorder) => recorder.frames.filter((frame) => frame.seq !== undefined);
    const last = numbered(without).find(done).seq;
    const seqs = (recorder: SseRecorder) => numbered(recorder).map((frame) => frame.seq).filter((seq) => seq <= last);
    const screens = new Set(numbered(watching).filter((frame) => frame.kind === "screen" && frame.seq <= last).map((frame) => frame.seq));
    expect(screens.has(screen.seq)).toBe(true);
    // Everything but the screen frames, which leave their numbers unused on this stream.
    expect(without.frames.filter((frame) => frame.kind === "screen")).toEqual([]);
    expect(seqs(without)).toEqual(seqs(watching).filter((seq) => !screens.has(seq)));

    for (const query of ["", "&screens=off"]) {
      const replay = await stream(`?since=${cursor}${query}`);
      expect(replay.frames[0].resumed, query).toBe(true);
      await replay.until(done);
      expect(replay.frames.filter((frame) => frame.kind === "screen"), query).toEqual([]);
      expect(seqs(replay), query).toEqual(seqs(without));
    }
  }, 120_000);
});

describe("live-only and droppable frames, in the modules the server uses", () => {
  const KINDS = ["screen", "power", "bot", "message", "config", "computer", "computer-control", "bots.order"];

  it("keeps only a slot for a screen and a power frame, and every other frame whole", () => {
    const buffer = new ReplayBuffer();
    KINDS.forEach((kind, index) => buffer.push({ seq: index + 1, kind, frame: `frame ${kind}`, clientFrame: `client ${kind}`, payload: { kind } }));
    expect([...buffer]).toEqual(KINDS.map((kind, index) => (kind === "screen" || kind === "power"
      ? { seq: index + 1, kind, frame: null, clientFrame: null, payload: null }
      : { seq: index + 1, kind, frame: `frame ${kind}`, clientFrame: `client ${kind}`, payload: { kind } })));
    // The slots still count: a stream resuming from before them has no gap.
    expect(buffer.covers(0, KINDS.length)).toBe(true);
  });

  it("drops only screen frames from a stream that is behind", () => {
    const written: string[] = [];
    const client = { backpressured: true, close: () => {}, res: { writableLength: 0, write: (chunk: string) => { written.push(chunk); return false; }, once: () => {} } };
    const dropped = KINDS.filter((kind) => deliverSseFrame(client, kind, kind) === "dropped");
    expect(dropped).toEqual(["screen"]);
    expect(written).toEqual(KINDS.filter((kind) => kind !== "screen"));
  });
});
