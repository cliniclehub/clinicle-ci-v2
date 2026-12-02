// Runs the Node server's agent platform groundwork for test_platform_rpc.py, one JSON line in and one out:
//
// - `world-start`, `in-flight`, `leased-step`, `executing-action`, `world-record`, `world-stop`: a store this server
//   wrote, opened by a host in "app" mode (host/agent-platform-world.testkit.ts), and the host socket (python-app/host.ts)
//   with that host's platform questions behind it, for the test's own host client to ask; requests (and ticks) put in
//   flight as forward.ts and platform-ticks.ts put them, a lazy body held back as held-body.ts holds it.
// - `limits`: the writer RPC's and the ticks' limits, which the app's must equal.
// - `rpc-start`, `rpc-write`, `rpc-raw`, `rpc-socket`, `rpc-tick`, `rpc-stop`: the real Python app started as this server
//   starts it (python-app/sidecar.ts, the launch line naming the platform's writer), and the writer RPC's client, the
//   ticks and this server's own call (internal-call.ts) against it; `rpc-socket` writes raw bytes on the app's socket
//   with this server's own principal signed for a path.
//
// Synthetic data only; touches nothing else.
import { randomBytes } from "node:crypto";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";

import { OWNER, platformWorld, sessionOf, type PlatformWorld } from "../../../ai/server/host/agent-platform-world.testkit.ts";
import { PLATFORM_TICK_GROUP, PLATFORM_WRITE_GROUP, platformSecretTarget } from "../../../ai/server/python-app/groups.ts";
import { heldBody } from "../../../ai/server/python-app/held-body.ts";
import { PLATFORM_CHECKS_MAX, PLATFORM_SQL_RUNS_MAX, PLATFORM_WEBHOOKS_MAX, startPythonHost, type InflightRequest, type InflightRequests, type PythonHost } from "../../../ai/server/python-app/host.ts";
import { callApp, SERVICE_AUTH } from "../../../ai/server/python-app/internal-call.ts";
import { createPlatformTicks, PLATFORM_TICK_BODY_MAX, PLATFORM_TICK_REPLY_MAX, type PlatformTick, type PlatformTicks } from "../../../ai/server/python-app/platform-ticks.ts";
import { createPlatformWriterClient, PLATFORM_WRITE_BODY_MAX, PLATFORM_WRITE_REPLY_MAX, PlatformWriterUnreachable, type PlatformWriterClient } from "../../../ai/server/python-app/platform-writer.ts";
import { PRINCIPAL_HEADER } from "../../../ai/server/python-app/principal.ts";
import { startPythonSidecar, type PythonSidecar } from "../../../ai/server/python-app/sidecar.ts";
import type { RequestAuth } from "../../../ai/server/request-auth.ts";

interface Host { world: PlatformWorld; host: PythonHost; inflight: InflightRequests }
interface Rpc { sidecar: PythonSidecar; client: PlatformWriterClient; ticks: PlatformTicks; inflight: InflightRequests; logs: string[] }
let hosted: Host | null = null;
let rpc: Rpc | null = null;

const authOf = (who: unknown): RequestAuth => (who === "owner" || who === undefined ? OWNER : sessionOf(String(who), String(who).startsWith("admin")));
const failure = (error: unknown) => (error instanceof PlatformWriterUnreachable ? { failed: error.failure } : { threw: error instanceof Error ? error.message : String(error) });

const out = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
out({ ready: true });
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (!line) continue;
  const ask = JSON.parse(line) as Record<string, unknown> & { op: string };
  if (ask.op === "limits") {
    out({ writeBody: PLATFORM_WRITE_BODY_MAX, writeReply: PLATFORM_WRITE_REPLY_MAX, tickBody: PLATFORM_TICK_BODY_MAX, tickReply: PLATFORM_TICK_REPLY_MAX,
      sqlRuns: PLATFORM_SQL_RUNS_MAX, checks: PLATFORM_CHECKS_MAX, webhooks: PLATFORM_WEBHOOKS_MAX });
  } else if (ask.op === "world-start") {
    const world = await platformWorld();
    const key = randomBytes(32);
    const inflight: InflightRequests = new Map();
    const host = await startPythonHost({
      socketPath: `${world.dataDir}/host.sock`, key: () => key, inflight, platformWriter: ask.told === "here" ? "here" : "app",
      handlers: {
        visibility: () => { throw new Error("unused"); }, scrubHeld: (texts) => texts, usageFacts: () => ({}), threadsShown: () => ({ shown: [], oddShown: [] }),
        traceLive: () => ({ turns: [], bots: {} }), traceTitles: () => ({ titles: [] }), knowledge: () => { throw new Error("unused"); }, platformWrites: () => world.app.hostSources,
      },
    });
    hosted = { world, host, inflight };
    out({ socket: host.socketPath, key: key.toString("hex"), connector: world.connector.id, secrets: [...world.vault.secrets.values.values()] });
  } else if (ask.op === "in-flight") {
    const { inflight } = hosted!;
    const method = String(ask.method ?? "POST");
    const path = String(ask.path);
    const entry: InflightRequest = { auth: ask.tick ? SERVICE_AUTH : authOf(ask.who), path, method, group: String(ask.group ?? (ask.tick ? PLATFORM_TICK_GROUP : PLATFORM_WRITE_GROUP)) };
    if ("body" in ask) {
      entry.readBody = async () => {
        const { shown, held } = heldBody(ask.body, platformSecretTarget(method, path)?.fields ?? []);
        entry.held = held;
        entry.shown = shown;
        return { body: shown };
      };
    }
    inflight.set(String(ask.rid), entry);
    out({ inflight: inflight.size });
  } else if (ask.op === "done") {
    hosted!.inflight.delete(String(ask.rid));
    out({ inflight: hosted!.inflight.size });
  } else if (ask.op === "leased-step") {
    out({ run: hosted!.world.leasedSqlStep(hosted!.world.here.people.alice) });
  } else if (ask.op === "executing-action") {
    const { here } = hosted!.world;
    out({ action: hosted!.world.executingAction(here.people.alice, here.people.alice) });
  } else if (ask.op === "world-record") {
    const { world } = hosted!;
    out({ sql: world.driver.calls.map(({ sql, parameters }) => ({ sql, parameters })), hooks: world.hooks.length, secrets: [...world.vault.secrets.values.values()] });
  } else if (ask.op === "world-stop") {
    if (hosted) {
      await hosted.host.close();
      await hosted.world.close();
      hosted = null;
    }
    out({ stopped: true });
  } else if (ask.op === "rpc-start") {
    const inflight: InflightRequests = new Map();
    const logs: string[] = [];
    const platformWriter = ask.platformWriter === "app" ? "app" : "here";
    const sidecar = startPythonSidecar({
      settings: { python: String(ask.python), appDir: String(ask.appDir) }, dataDir: String(ask.dir), groups: ask.groups as string[], platformWriter,
      env: { PATH: process.env.PATH, HOME: process.env.HOME }, log: (text) => logs.push(text),
    });
    rpc = { sidecar, client: createPlatformWriterClient({ sidecar }), ticks: createPlatformTicks({ writer: platformWriter, sidecar, inflight }), inflight, logs };
    out({ ready: await sidecar.whenReady(20_000) });
  } else if (ask.op === "rpc-write") {
    const { client } = rpc!;
    const fields = ask.fields as Record<string, never>;
    let answer: unknown;
    try {
      const op = String(ask.write);
      if (op === "forget-bot") await client.forgetBot(fields.bot);
      else if (op === "sql-agent-draft") await client.sqlAgentDraft(fields);
      else if (op === "person-left") await client.personLeft(fields.email, fields.actor);
      else if (op === "audit") await client.audit(fields.row);
      else answer = { saved: await client.saveConnector(fields) };
      answer ??= { ok: true };
    } catch (error) {
      answer = failure(error);
    }
    out({ answer });
  } else if (ask.op === "rpc-raw") {
    const reply = await callApp(rpc!.sidecar, null, { path: String(ask.path), body: Buffer.from(String(ask.body), "base64"), timeoutMs: 10_000, replyMax: 1 << 20 });
    out({ reply });
  } else if (ask.op === "rpc-socket") {
    const path = String(ask.path);
    const principal = rpc!.sidecar.signInternal({ rid: randomBytes(16).toString("hex"), iat: Date.now(), method: "POST", path, auth: SERVICE_AUTH });
    const raw = Buffer.from(String(ask.raw), "base64").toString("latin1").replace("{{PRINCIPAL}}", `${PRINCIPAL_HEADER}: ${principal}`);
    const reply = await new Promise<string>((resolve) => {
      const chunks: Buffer[] = [];
      const socket = createConnection(rpc!.sidecar.socketPath());
      socket.on("data", (chunk: Buffer) => chunks.push(chunk));
      socket.on("error", () => resolve(Buffer.concat(chunks).toString("latin1")));
      socket.on("close", () => resolve(Buffer.concat(chunks).toString("latin1")));
      socket.setTimeout(3_000, () => socket.destroy());
      socket.end(Buffer.from(raw, "latin1"));
    });
    out({ reply: reply.split("\r\n")[0] ?? "", body: reply.slice(reply.indexOf("\r\n\r\n") + 4) });
  } else if (ask.op === "rpc-tick") {
    out({ answer: await rpc!.ticks.tick(ask.kind as PlatformTick, (ask.fields ?? {}) as Record<string, unknown>), inflight: rpc!.inflight.size });
  } else if (ask.op === "rpc-stop") {
    const logs = rpc?.logs ?? [];
    if (rpc) {
      rpc.ticks.stop();
      await rpc.sidecar.close();
      rpc = null;
    }
    out({ stopped: true, logs });
  } else if (ask.op === "end") break;
}
if (rpc) await rpc.sidecar.close();
if (hosted) {
  await hosted.host.close();
  await hosted.world.close();
}
process.exit(0);
