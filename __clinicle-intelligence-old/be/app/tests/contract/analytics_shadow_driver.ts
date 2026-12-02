// The analytics engine shadowed end to end (Slice 5 step b): the Node server's own python-app module starts the real
// Python app with OMB_PYTHON_SHADOW=analytics, and the platform's own analytics ask (the semantic layer's graph:
// resolve_intent plans through createAnalytics' `plan`, generate_sql compiles with compilePlan, respond words the rows
// with `render`) answers each question test_analytics_shadow_contract.py asks, over a synthetic messages view in an
// in-memory DuckDB standing in for SQL Server (semantic.testkit.ts), with ollama.ts's own JSON model over a scripted
// reply where the planner asks one. The server's shadow client (python-app/shadow.ts createShadow, on the sidecar the
// module started) shows every planning, compiled plan and answer to the app, and this waits for it after each question.
// Prints each answer with the shadow on and off, the app's counts, the client's counts and the module's log lines. Each
// `held` value is a held secret for the whole run.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";

import type { SqlMappingDefinition } from "../../../ai/shared/agent-platform.ts";
import { ollamaJsonModel } from "../../../ai/server/agent-platform/analytics/ollama.ts";
import { duckDriver, semanticFixture } from "../../../ai/server/agent-platform/semantic/semantic.testkit.ts";
import { MESSAGES_VIEW, messagesTable } from "../../../ai/server/agent-platform/semantic/semantic.testkit.data.ts";
import { createPythonApp } from "../../../ai/server/python-app/index.ts";
import { createShadow } from "../../../ai/server/python-app/shadow.ts";
import type { PythonSidecar } from "../../../ai/server/python-app/sidecar.ts";
import { setShadowHook } from "../../../ai/server/shadow-hook.ts";
import { addHeldSecretScrubber, HELD_SECRET_MASK } from "../../../ai/shared/redact.ts";

interface Request { dataDir: string; held: string[]; questions: Array<{ question: string; conversation: string }> }

// Saturday 3 January 2026, 09:00 UTC (semantic.analytics.test.ts).
const NOW = Date.UTC(2026, 0, 3, 9, 0, 0);
const EVERYONE = { everyone: true, teams: [], people: [] };
const definition: SqlMappingDefinition = {
  domain: "Messaging", entities: [], relationships: [], definitions: [], statusMappings: [], templates: [],
  objects: [{ name: MESSAGES_VIEW, description: "One row per send attempt", time: { column: "CreatedAt", storedAs: "utc", timezone: "Asia/Amman" },
    columns: [{ name: "MessageID", description: "", role: "identifier" }, { name: "Status", description: "", role: "dimension" }, { name: "CreatedAt", description: "", role: "time" },
      { name: "DeliveredAt", description: "", role: "time" }, { name: "Channel", description: "", role: "dimension", synonyms: ["channel", "القناة"] }, { name: "CostJod", description: "", role: "measure" }] }],
  metrics: [
    { id: "send_attempts", name: "Send attempts", description: "Rows", object: MESSAGES_VIEW, aggregation: "count", synonyms: ["attempts", "المحاولات"] },
    { id: "messages", name: "Messages", description: "Distinct messages", object: MESSAGES_VIEW, aggregation: "count_distinct", column: "MessageID", synonyms: ["الرسائل"] },
    { id: "delivered_messages", name: "Delivered messages", description: "", object: MESSAGES_VIEW, aggregation: "count_distinct", column: "MessageID", filters: [{ column: "Status", op: "eq", values: ["3"] }] },
    { id: "delivery_rate", name: "Delivery rate", description: "", object: MESSAGES_VIEW, aggregation: "ratio", numerator: "delivered_messages", denominator: "messages", synonyms: ["نسبة التسليم"] },
    { id: "cost", name: "Cost", description: "", object: MESSAGES_VIEW, aggregation: "sum", column: "CostJod", unit: "JOD", synonyms: ["spend", "التكلفة"] },
    { id: "average_cost", name: "Average cost", description: "Over messages that have a cost", object: MESSAGES_VIEW, aggregation: "avg", column: "CostJod" },
    { id: "costly", name: "Costly attempts", description: "", object: MESSAGES_VIEW, aggregation: "count", filters: [{ column: "CostJod", op: "gte", values: ["2"] }] },
  ],
  values: [{ id: "channel_sms", object: MESSAGES_VIEW, column: "Channel", canonical: "SMS", aliases: ["sms", "text"] }, { id: "channel_email", object: MESSAGES_VIEW, column: "Channel", canonical: "Email", aliases: ["email", "بريد"] }],
};

/** The local model: a plan for the request's first metric, once after a reply that is not JSON. */
function scriptedModel() {
  let calls = 0;
  return ollamaJsonModel({ ollamaUrl: "http://127.0.0.1:11434", model: "fake-7b", timeoutMs: 30_000, contextTokens: 131_072 }, (async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body)) as { format: { properties: { metric: { enum: string[] } } } };
    calls += 1;
    const metric = body.format.properties.metric.enum.find(Boolean) ?? "";
    const content = calls % 3 === 1 ? "Here is the plan." : JSON.stringify({ metric, valueIds: [], timePreset: "last_month", from: "", to: "", groupBy: "", series: "none", rank: "none", clarification: "" });
    return new Response(JSON.stringify({ message: { content }, model: "fake-7b", done_reason: "stop", prompt_eval_count: 50, eval_count: 20 }));
  }) as unknown as typeof fetch);
}

type Counts = Record<string, { compared: number; differed: number }>;
const request = JSON.parse(readFileSync(0, "utf8")) as Request;
const logs: string[] = [];
const app = createPythonApp({ dataDir: request.dataDir, env: process.env, log: (line) => logs.push(line) });
const sidecar = app.sidecar as PythonSidecar;

function health(): Promise<Counts> {
  const path = "/api/python/health";
  const principal = sidecar.sign({ rid: randomUUID(), iat: Date.now(), method: "GET", path, auth: { kind: "loopback", scopes: ["admin"], trust: "service" } });
  return new Promise((resolve, reject) => {
    const asked = httpRequest({ socketPath: sidecar.socketPath(), path, headers: { "x-clinicle-principal": principal } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve((JSON.parse(Buffer.concat(chunks).toString("utf8")) as { shadow: Counts }).shadow));
    });
    asked.on("error", reject);
    asked.end();
  });
}

/** An answer without what differs between any two runs: the run and query ids, and when it ran. */
const comparable = (answer: unknown, ids: string[]) => ids.reduce((text, id) => text.split(id).join("<id>"),
  JSON.stringify(answer, (key, value: unknown) => ["runId", "queryId", "executedAt", "durationMs", "clarificationId"].includes(key) ? undefined : value));

async function askAll(shadow: ReturnType<typeof createShadow> | null): Promise<string[]> {
  const driver = await duckDriver([messagesTable()]);
  const fx = semanticFixture({ driver, now: () => NOW, jsonModel: scriptedModel() });
  fx.platform.analyticsSettings.save({ ollamaUrl: "http://127.0.0.1:11434", model: "fake-7b", planner: "auto", timeoutMs: 30_000, timezone: "Asia/Amman" }, fx.people.admin);
  const connector = fx.connect("Messaging");
  const draft = fx.platform.sql.saveMappingSet({ connectorId: connector.id, name: "Messaging", audience: EVERYONE, definition }, fx.people.admin);
  const catalog = fx.platform.sql.approveMappingSet(draft.id, fx.people.admin);
  fx.bot("messages", connector.id, [catalog.id], [MESSAGES_VIEW]);
  const out: string[] = [];
  try {
    for (const { question, conversation } of request.questions) {
      const answer = await fx.ask("messages", fx.people.alice, question, conversation).catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }));
      out.push(comparable(answer, [catalog.id, connector.id]));
      if (shadow) await shadow.settled();
    }
  } finally {
    fx.platform.close();
  }
  return out;
}

const result: { alone: string[] | null; shadowed: string[] | null; counts: Counts | null; clientCounts: unknown; logs: string[] } = {
  alone: null, shadowed: null, counts: null, clientCounts: null, logs,
};
try {
  if (!await sidecar.whenReady(30_000)) throw new Error(`the Python app did not start:\n${logs.join("\n")}`);
  // Saying what it masks, as the server's scrubbers do (python-app/shadow.ts reads a list of strings on across them for one).
  addHeldSecretScrubber((text) => request.held.reduce((out, held) => out.split(held).join(HELD_SECRET_MASK), text), () => ({ generation: 1, holds: request.held.length > 0, forms: request.held }));
  // The module's own client, on the sidecar it started, so each question can wait for its comparisons.
  const shadow = createShadow({ sidecar, libraries: ["analytics"], log: (line) => logs.push(line) });
  setShadowHook(shadow.hook);
  result.shadowed = await askAll(shadow);
  result.counts = await health();
  result.clientCounts = shadow.counts();
  // The same again with no shadow: every answer must be the same.
  setShadowHook(null);
  result.alone = await askAll(null);
} finally {
  await app.close();
}
process.stdout.write(JSON.stringify(result));
