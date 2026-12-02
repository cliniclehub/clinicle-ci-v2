// Runs the Node server's end of the internal MCP route's forward hook for test_platform_mcp.py, one JSON line in and
// one out, against the real Python app started as this server starts it (python-app/sidecar.ts):
//
// - `start`: the app, with the launch line naming the platform's writer or not; with it a platform host in "app" mode
//   (host/agent-platform-world.testkit.ts) whose internal route forwards through this server's own client.
// - `route`: one request of a turn to that host's internal MCP route, and what the ledger holds of the run it names.
// - `call`: the client's own call (python-app/platform-mcp.ts).
// - `raw`: a request on the app's socket under a principal signed as this server signs a forwarded request, its own
//   call, or none; `limits`; `stop`.
//
// Synthetic data only; touches nothing else.
import { randomBytes } from "node:crypto";
import { request as httpRequest, type ServerResponse } from "node:http";
import { createInterface } from "node:readline";

import { createAgentPlatformHost, type AgentPlatformHost } from "../../../ai/server/host/agent-platform-host.ts";
import { platformWorld, recordingWrites, type PlatformWorld } from "../../../ai/server/host/agent-platform-world.testkit.ts";
import { SERVICE_AUTH } from "../../../ai/server/python-app/internal-call.ts";
import { createPlatformMcpClient, PLATFORM_MCP_BODY_MAX, PLATFORM_MCP_PATH, type PlatformMcpClient, type PlatformToolAnswer, type PlatformToolCall } from "../../../ai/server/python-app/platform-mcp.ts";
import { PRINCIPAL_HEADER } from "../../../ai/server/python-app/principal.ts";
import { startPythonSidecar, type PythonSidecar } from "../../../ai/server/python-app/sidecar.ts";
import { PLATFORM_INTERNAL_MCP_PATH } from "../../../ai/server/routes/agent-platform-internal.ts";

interface Running { sidecar: PythonSidecar; client: PlatformMcpClient; world: PlatformWorld; host: AgentPlatformHost; answers: Array<{ call: PlatformToolCall; answer: PlatformToolAnswer }>; logs: string[] }
let running: Running | null = null;

async function stop() {
  const logs = running?.logs ?? [];
  if (running) {
    await running.sidecar.close();
    running.host.platform.close();
    await running.world.close();
    running = null;
  }
  return logs;
}

const out = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
out({ ready: true });
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (!line) continue;
  const ask = JSON.parse(line) as Record<string, unknown> & { op: string };
  if (ask.op === "limits") {
    out({ body: PLATFORM_MCP_BODY_MAX, path: PLATFORM_MCP_PATH });
  } else if (ask.op === "start") {
    const logs: string[] = [];
    const sidecar = startPythonSidecar({
      settings: { python: String(ask.python), appDir: String(ask.appDir) }, dataDir: String(ask.dir), groups: ["python-health"],
      platformWriter: ask.platformWriter === "app" ? "app" : "here", env: { PATH: process.env.PATH, HOME: process.env.HOME }, log: (text) => logs.push(text),
    });
    const client = createPlatformMcpClient({ sidecar });
    const answers: Running["answers"] = [];
    const world = await platformWorld();
    const recorded = recordingWrites();
    const host = createAgentPlatformHost({
      ...world.hostDeps, writer: "app", writes: recorded.writes, ticks: recorded.ticks, warn: () => {},
      mcp: { call: async (call) => { const answer = await client.call(call); answers.push({ call, answer }); return answer; } },
    });
    running = { sidecar, client, world, host, answers, logs };
    out({ ready: await sidecar.whenReady(20_000) });
  } else if (ask.op === "route") {
    const { host, answers } = running!;
    const before = answers.length;
    let reply: unknown;
    await host.internalRoute({
      method: "POST", path: PLATFORM_INTERNAL_MCP_PATH, res: {} as ServerResponse, requireActive: () => {}, turn: ask.turn as never, readBody: async () => ask.body,
      json: ((_res: ServerResponse, status: number, body: unknown) => { reply = { status, body }; }) as never,
    });
    const forwarded = answers.slice(before);
    const run = forwarded[0]?.call.run;
    // How many agents the ledger pins to the run the call named; null with no record of it, as once the app ran nothing.
    const witnessed = run ? host.ledger!.run(run) : null;
    out({ reply, forwarded, pinned: witnessed ? Object.keys(witnessed.pinned).length : null });
  } else if (ask.op === "call") {
    out({ answer: await running!.client.call(ask.call as PlatformToolCall) });
  } else if (ask.op === "raw") {
    const { sidecar } = running!;
    const path = String(ask.path ?? PLATFORM_MCP_PATH);
    const claims = { rid: randomBytes(16).toString("hex"), iat: Date.now(), method: "POST", path, auth: SERVICE_AUTH, ...(ask.ctx ? { ctx: ask.ctx as Record<string, unknown> } : {}) };
    const principal = ask.signer === "forwarded" ? sidecar.sign(claims) : ask.signer === "internal" ? sidecar.signInternal(claims) : null;
    const body = Buffer.from(String(ask.body), "utf8");
    out(await new Promise((resolve) => {
      const request = httpRequest({ socketPath: sidecar.socketPath(), path, method: "POST", timeout: 10_000,
        headers: { host: "python-app", "content-type": "application/json", "content-length": body.length, ...(principal ? { [PRINCIPAL_HEADER]: principal } : {}) } }, (reply) => {
        const chunks: Buffer[] = [];
        reply.on("data", (chunk: Buffer) => chunks.push(chunk));
        reply.on("end", () => resolve({ status: reply.statusCode, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown }));
      });
      request.on("error", (error) => resolve({ status: 0, json: error.message }));
      request.end(body);
    }));
  } else if (ask.op === "stop") {
    out({ stopped: true, logs: await stop() });
  } else if (ask.op === "end") break;
}
await stop();
process.exit(0);
