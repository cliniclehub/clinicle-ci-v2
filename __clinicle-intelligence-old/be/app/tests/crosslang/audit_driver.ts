// Runs the Node server's own outbound audit writer (data-protection/audit.ts) and the guard that builds its records
// (data-protection/guard.ts) for test_audit_parity.py and test_audit_roundtrip.py, one JSON line in and one out:
//
// - `open`: a new writer, `outboundAuditLog(file, anchor)`, as one server process makes. Its anchors go to the test,
//   never to the OS log.
// - `write`: that writer called with each record in turn; the anchors it sent and what it warned (console.warn's
//   arguments) during the call come back.
// - `umask`: this process's umask, so a case can run under another one.
// - `guard`: createDataProtection's own records, as JSON.stringify writes them, for each scenario's calls.
//
// Records arrive as JSON; {"$js": name} stands for a value JSON cannot carry (NaN, Infinity, -Infinity, -0,
// undefined), set as an own property so a spread copies it as Node would. The test makes every folder; this driver
// touches only the files it is given.
import { createInterface } from "node:readline";

import { outboundAuditLog, type OutboundRecord } from "../../../ai/server/data-protection/audit.ts";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Request =
  | { op: "open"; id: string; file: string }
  | { op: "write"; id: string; records: Json[] }
  | { op: "close"; id: string }
  | { op: "umask"; mask: number }
  | { op: "guard"; scenarios: Scenario[] }
  | { op: "end" };

interface Scenario {
  policy: Record<string, unknown>;
  entry: Record<string, unknown>;
  now: number;
  models?: string;
  calls: Array<Record<string, unknown>>;
}

const SPECIAL: Record<string, unknown> = { NaN: Number.NaN, Infinity: Number.POSITIVE_INFINITY, "-Infinity": Number.NEGATIVE_INFINITY, "-0": -0, undefined };

function revive(value: Json): unknown {
  if (Array.isArray(value)) return value.map(revive);
  if (value === null || typeof value !== "object") return value;
  const keys = Object.keys(value);
  if (keys.length === 1 && keys[0] === "$js" && typeof value.$js === "string" && value.$js in SPECIAL) return SPECIAL[value.$js];
  // Own data properties, as JSON.parse makes them: a plain assignment to "__proto__" would set the prototype instead.
  const out: Record<string, unknown> = {};
  for (const key of keys) Object.defineProperty(out, key, { value: revive(value[key]!), enumerable: true, writable: true, configurable: true });
  return out;
}

let anchors: string[] = [];
let warnings: string[][] = [];
console.warn = (...args: unknown[]) => { warnings.push(args.map(String)); };
const writers = new Map<string, (record: OutboundRecord) => void>();

async function guard(scenarios: Scenario[]): Promise<string[][]> {
  const { createDataProtection } = await import("../../../ai/server/data-protection/guard.ts");
  const out: string[][] = [];
  for (const scenario of scenarios) {
    const records: string[] = [];
    const protection = createDataProtection({
      policy: () => scenario.policy as never,
      audit: (record) => { records.push(JSON.stringify(record)); },
      now: () => new Date(scenario.now),
    });
    const ok = async () => "{}";
    const instance = {
      instanceId: String(scenario.entry.instanceId ?? "i"),
      models: { default: scenario.models },
      adapter: {
        sendTurn: ok, respondToRequest: ok, steer: ok,
        cacheKeepWarm: { ping: ok, compact: ok },
      },
      generateText: ok, generateMemoryText: ok, warmModel: ok, reviewPermission: ok,
    };
    const entry = scenario.entry as never;
    const guarded = protection.guardInstance(instance as never, entry) as unknown as {
      adapter: Record<string, (...args: unknown[]) => Promise<unknown>> & { cacheKeepWarm: Record<string, (...args: unknown[]) => Promise<unknown>> };
      generateText(prompt: string, options?: unknown): Promise<string>;
      generateMemoryText(prompt: string, options?: unknown): Promise<string>;
      warmModel(model?: string): Promise<unknown>;
      reviewPermission(prompt: string): Promise<string>;
    };
    for (const call of scenario.calls) {
      const text = (name: string) => String(call[name] ?? "");
      const model = typeof call.model === "string" ? call.model : undefined;
      try {
        switch (call.kind) {
          case "helper": protection.authorizeHelper(text("service")); break;
          case "speech": protection.authorizeSpeech(call.target as never); break;
          case "knowledge": protection.authorizeKnowledge(text("botId"), text("instanceId"), entry, model); break;
          case "knowledge-text": await protection.guardKnowledgeText(text("botId"), text("instanceId"), entry, ok, model)(text("prompt")); break;
          case "turn": await guarded.adapter.sendTurn!({ botId: call.botId, text: text("text"), model }); break;
          case "respond": await guarded.adapter.respondToRequest!("t", "r", { behavior: "answer", message: call.message }); break;
          case "steer": await guarded.adapter.steer!("t", text("text"), []); break;
          case "ping": await guarded.adapter.cacheKeepWarm.ping!("t", {}); break;
          case "compact": await guarded.adapter.cacheKeepWarm.compact!("t", { instructions: text("text") }); break;
          case "text": await guarded.generateText(text("text"), model ? { model } : undefined); break;
          case "memory-text": await guarded.generateMemoryText(text("text"), model ? { model } : undefined); break;
          case "warm": await guarded.warmModel(model); break;
          case "review": await guarded.reviewPermission(text("text")); break;
          default: throw new Error(`unknown call ${String(call.kind)}`);
        }
      } catch (error) {
        if (!(error instanceof Error) || !("reason" in error)) throw error;
      }
    }
    out.push(records);
  }
  return out;
}

async function answer(request: Request): Promise<unknown> {
  switch (request.op) {
    case "open":
      // No fsync: it changes no byte, and the corpus writes tens of thousands of rows. Its own tests cover it.
      writers.set(request.id, outboundAuditLog(request.file, (message) => { anchors.push(message); }, () => {}));
      return { ok: true };
    case "write": {
      const write = writers.get(request.id);
      if (!write) throw new Error(`no writer ${request.id}`);
      anchors = [];
      warnings = [];
      for (const record of request.records) write(revive(record) as OutboundRecord);
      return { anchors, warnings };
    }
    case "close":
      writers.delete(request.id);
      return { ok: true };
    case "umask":
      return { old: process.umask(request.mask) };
    case "guard":
      return { records: await guard(request.scenarios) };
    default:
      throw new Error("unknown op");
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
process.stdout.write(`${JSON.stringify({ ready: true })}\n`);
for await (const line of lines) {
  const request = JSON.parse(line) as Request;
  if (request.op === "end") break;
  let reply: unknown;
  try {
    reply = await answer(request);
  } catch (error) {
    reply = { error: String(error instanceof Error ? error.stack : error) };
  }
  process.stdout.write(`${JSON.stringify(reply)}\n`);
}
process.exit(0);
