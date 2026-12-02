// Records what the Node server's semantic layer does, so that test_semantic_replay.py can make the Python port do it
// again (Slice 5 step f). A vitest setup file (semantic.vitest.config.ts): it changes no source, it mocks the modules
// service.ts builds the layer from, while the server's own semantic tests (and semantic_fuzz.record.ts) run.
//
// An operation is a call into a ported module (registry, clarifications, retrieval's index, runs, roles, readiness, the
// two graphs, the checkpoint saver) from code that is not ported. While it runs, every call it makes to what is not
// ported (the SQL connections, discovery, profiling, the metadata agent, the analytics engine and its model, the audit
// log, the closures service.ts passes in) is kept with what it answered or threw, and any operation made from inside
// such a call (a hook that moves the index, a new snapshot that marks definitions stale) is kept inside it. After each
// operation the semantic tables are written down. Nothing here changes what the server does, except that a ported
// module sees one clock per operation and a node takes no time.
import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { afterAll, expect, vi } from "vitest";

/* eslint-disable @typescript-eslint/no-explicit-any -- a recorder of whatever passes through */
type Any = any;
interface Layer { platform: Any; database: string; store?: string; ops: Any[]; shared: { inflight: number; last: Record<string, string> }; schema: string[]; dead?: string; stopped?: boolean; vectors?: () => boolean }
interface Frame { layer: Layer; mode: "ported" | "boundary"; op: Any; entry?: Any }

const out = process.env.OMB_SEMANTIC_RECORD;
if (!out) throw new Error("OMB_SEMANTIC_RECORD names the directory the recordings go to.");
const frames = new AsyncLocalStorage<Frame>();
const layers: Layer[] = [];
const state = vi.hoisted(() => ({ building: null as unknown }));
const building = () => state.building as Layer | null;
let opened = 0;
let started = 0;
// What is known of each database: layers on one file (two workspaces, or a restart) share it.
const databases = new Map<string, Layer["shared"]>();
function sharedBy(database: string): Layer["shared"] {
  const known = database ? databases.get(database) : undefined;
  const found = known ?? { inflight: 0, last: {} };
  if (database) databases.set(database, found);
  return found;
}

const TABLES: Record<string, string> = {
  semantic_runs: "", clarification_requests: "", clarification_answers: "", semantic_definitions: "", semantic_approvals: "",
  semantic_proposals: "", semantic_examples: "", semantic_index: "", semantic_index_jobs: "", platform_settings: " WHERE key LIKE 'semantic%'",
};
const STATE_KEYS = ["runId", "question", "botId", "conversationKey", "plan", "memory", "gate", "route", "repairs", "feedback", "hinted", "inferring",
  "clarificationId", "waits", "final", "connectorId", "objects", "mappingSetId", "sampleRows", "useModel", "snapshotId", "fingerprint", "present",
  "proposals", "blocked", "warnings", "reused", "proposed", "clarificationIds", "rediscovered", "outcome"];

const realNow = performance.now.bind(performance);
performance.now = () => frames.getStore()?.mode === "ported" ? 0 : realNow();
const realUuid = crypto.randomUUID.bind(crypto);
crypto.randomUUID = ((...args: []) => {
  const value = realUuid(...args);
  const frame = frames.getStore();
  if (frame?.mode === "ported" && /agent-platform\/semantic\/(?:runs|clarifications|retrieval)\.ts/u.test(new Error().stack ?? "")) frame.op.uuids.push(value);
  return value;
}) as typeof crypto.randomUUID;
syncBuiltinESMExports();

/** JSON as the port will read it: an argument left out is marked, a function is only said to be one. */
function encode(value: unknown): Any {
  const text = JSON.stringify(value, (_key, entry) => typeof entry === "function" ? { __fn__: true } : entry as unknown);
  return text === undefined ? null : JSON.parse(text);
}
function encodeArgs(args: unknown[]): Any[] {
  const list = [...args];
  while (list.length && list.at(-1) === undefined) list.pop();
  return list.map((value) => value === undefined ? { __undefined__: true } : encode(value));
}
function failureOf(error: Any): Any {
  const kind = error?.constructor?.name === "ModelError" ? "model" : error?.constructor?.name === "PlatformError" ? "platform" : "error";
  return { kind, name: error?.name ?? "", message: String(error?.message ?? error), ...(kind === "error" ? {} : { status: error.status }),
    ...(kind === "model" ? { category: error.category } : {}), ...(error?.issues === undefined ? {} : { issues: encode(error.issues) }) };
}
/** Runs `work` and writes down how it ended, whether it answers now or later. */
function settle(work: () => unknown, done: (outcome: Any) => void, wrap: (value: Any) => Any = (value) => value): Any {
  let value: Any;
  try { value = work(); } catch (error) { done({ error: failureOf(error) }); throw error; }
  if (value && typeof value.then === "function") {
    return value.then((resolved: Any) => { done({ result: encode(resolved) }); return wrap(resolved); }, (error: unknown) => { done({ error: failureOf(error) }); throw error; });
  }
  done({ result: encode(value) });
  return wrap(value);
}

// The recorder reads whole tables through the raw handle, not the store's scoped one: a file can hold two workspaces (a
// second layer on it), and the port's replay reads its tables whole.
/** How many checkpoints are saved as a call is made: what a server stopped then would find. */
const saved = (layer: Layer) => Number(layer.platform.db.prepare("SELECT COUNT(*) AS n FROM graph_checkpoints").get().n);

/** A call a ported module makes to what is not ported. Anyone else's call passes straight through. */
function boundary(layer: Layer, dep: string, fn: (...args: Any[]) => Any, wrap?: (value: Any) => Any) {
  return (...args: Any[]) => {
    const frame = frames.getStore();
    if (!frame || frame.mode !== "ported" || frame.layer !== layer) return fn(...args);
    const entry: Any = { dep, args: encodeArgs(args), nested: [], saved: saved(layer) };
    frame.op.calls.push(entry);
    return frames.run({ layer, mode: "boundary", op: frame.op, entry }, () => settle(() => fn(...args), (outcome) => Object.assign(entry, outcome), wrap));
  };
}
const boundaries = (layer: Layer, name: string, object: Any, wraps: Record<string, (value: Any) => Any> = {}) => new Proxy(object, {
  get(target, key) {
    const value = Reflect.get(target, key) as unknown;
    return typeof value === "function" ? boundary(layer, `${name}.${String(key)}`, (value as (...args: Any[]) => Any).bind(target), wraps[String(key)]) : value;
  },
});
const modelCall = (layer: Layer, dep: string) => (model: Any) => model ? boundary(layer, dep, model as (...args: Any[]) => Any) : model;

/** The planner, whose calls of the run's model are part of what it did. */
function planner(layer: Layer, plan: (context: Any) => Any) {
  return (context: Any) => {
    const frame = frames.getStore();
    if (!frame || frame.mode !== "ported" || frame.layer !== layer) return plan(context);
    const entry: Any = { dep: "plan", args: encodeArgs([context]), nested: [], modelCalls: [], saved: saved(layer) };
    frame.op.calls.push(entry);
    const model = context.model ? (call: Any) => {
      const asked: Any = { call: encode(call) };
      entry.modelCalls.push(asked);
      return settle(() => context.model(call), (outcome) => Object.assign(asked, outcome));
    } : context.model;
    return frames.run({ layer, mode: "boundary", op: frame.op, entry }, () => settle(() => plan({ ...context, model }), (outcome) => Object.assign(entry, outcome)));
  };
}

function checkpointSummary(layer: Layer): string {
  const db = layer.platform.db;
  const rows = db.prepare("SELECT thread_id, checkpoint_id, checkpoint FROM graph_checkpoints ORDER BY thread_id, checkpoint_id").all() as Any[];
  const threads: Record<string, Any> = {};
  for (const row of rows) {
    const saved = JSON.parse(Buffer.from(row.checkpoint as Uint8Array).toString("utf8"));
    const writes = db.prepare("SELECT channel, value FROM graph_writes WHERE thread_id = ? AND checkpoint_id = ? ORDER BY channel").all(row.thread_id, row.checkpoint_id) as Any[];
    const values = saved.channel_values as Record<string, unknown>;
    threads[row.thread_id as string] = {
      checkpoints: (threads[row.thread_id as string]?.checkpoints ?? 0) + 1,
      state: Object.fromEntries(STATE_KEYS.filter((key) => key in values).map((key) => [key, values[key]])),
      interrupts: writes.filter(({ channel }) => channel === "__interrupt__").flatMap(({ value }) => [JSON.parse(Buffer.from(value as Uint8Array).toString("utf8"))].flat().map((one: Any) => one.value)),
    };
  }
  return JSON.stringify(threads);
}
function snapshot(layer: Layer): Record<string, string> {
  const found: Record<string, string> = {};
  for (const [table, where] of Object.entries(TABLES)) {
    found[table] = JSON.stringify(layer.platform.db.prepare(`SELECT * FROM ${table}${where} ORDER BY rowid`).all(), (_key, value) => value instanceof Uint8Array || value?.type === "Buffer" ? "blob" : value as unknown);
  }
  found.checkpoints = checkpointSummary(layer);
  return found;
}
const changed = (before: Record<string, string>, after: Record<string, string>) => Object.fromEntries(Object.entries(after).filter(([name, text]) => before[name] !== text).map(([name, text]) => [name, JSON.parse(text)]));

/** An operation: a call into a ported module from code that is not ported. */
function operation(layer: Layer, target: string, method: string, fn: (...args: Any[]) => Any) {
  return (...args: Any[]) => {
    const frame = frames.getStore();
    if (layer.dead || layer.stopped || (frame?.mode === "ported" && frame.layer === layer)) return fn(...args);
    if (layer.vectors?.()) { layer.dead = "an embedding model is configured: the vector queue is not ported"; return fn(...args); }
    const op: Any = { target, method, args: encodeArgs(args), calls: [], uuids: [], now: layer.platform.clock(), seq: started++ };
    const passed = args.map((value, index) => typeof value === "function" ? boundary(layer, `argument${index}`, value as (...rest: Any[]) => Any) : value);
    const nested = frame?.mode === "boundary" && frame.layer === layer;
    if (nested) frame.entry.nested.push(op);
    else {
      if (layer.shared.inflight === 0) {
        const before = snapshot(layer);
        // What was written between operations by code that is not ported.
        op.reset = changed(layer.shared.last, before);
      } else op.overlaps = true;
      layer.ops.push(op);
      layer.shared.inflight++;
    }
    const done = (outcome: Any) => {
      Object.assign(op, outcome);
      if (nested) return;
      if (--layer.shared.inflight === 0) { const after = snapshot(layer); op.tables = changed(layer.shared.last, after); layer.shared.last = after; }
    };
    return frames.run({ layer, mode: "ported", op }, () => settle(() => fn(...passed), done));
  };
}
function operations(layer: Layer, target: string, object: Any): Any {
  const recorded: Any = {};
  for (const [name, value] of Object.entries(object as Record<string, unknown>)) {
    let method: unknown = typeof value === "function" ? operation(layer, target, name, (value as (...args: Any[]) => Any).bind(object)) : value;
    // A test that puts its own code inside a ported module (to act between two of its steps) cannot be made again by
    // the port: the recording ends there. The fuzz acts between steps from a call the port does make.
    Object.defineProperty(recorded, name, { enumerable: true, get: () => method, set: (given: unknown) => { layer.stopped = true; method = given; } });
  }
  return recorded;
}

/** A ported module's clock: one reading per operation. */
const clock = (layer: Layer, now: (() => number) | undefined) => {
  layer.platform.clock = now ?? Date.now;
  return () => { const frame = frames.getStore(); return frame?.mode === "ported" ? frame.op.now as number : (now ?? Date.now)(); };
};

vi.mock("../../../ai/server/agent-platform/semantic/service.ts", async (original) => {
  const actual = await original<Any>();
  return { ...actual, createSemanticLayer: (deps: Any) => {
    const db = deps.platform;
    // A layer opened on the database of an earlier one (a restart) continues it: the port's replay does too.
    const database = String(db.db.location() ?? "");
    const layer: Layer = { platform: db, database: database || `memory ${opened++}`, ops: [], shared: sharedBy(database),
      schema: (db.all("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, rowid") as Any[]).map(({ sql }) => sql as string) };
    layers.push(layer);
    state.building = layer;
    try { return actual.createSemanticLayer(deps); } finally { state.building = null; }
  } };
});
vi.mock("../../../ai/server/agent-platform/semantic/runs.ts", async (original) => {
  const actual = await original<Any>();
  return { ...actual, createRunStore: (platform: Any, now?: () => number) => {
    const layer = building();
    return layer ? operations(layer, "runs", actual.createRunStore(platform, clock(layer, now))) : actual.createRunStore(platform, now);
  } };
});
vi.mock("../../../ai/server/agent-platform/semantic/roles.ts", async (original) => {
  const actual = await original<Any>();
  return { ...actual, createSemanticRoles: (deps: Any) => {
    const layer = building();
    if (!layer) return actual.createSemanticRoles(deps);
    return operations(layer, "roles", actual.createSemanticRoles({ ...deps, audit: boundaries(layer, "audit", deps.audit), teams: boundary(layer, "teams", deps.teams), now: clock(layer, deps.now) }));
  } };
});
vi.mock("../../../ai/server/agent-platform/semantic/registry.ts", async (original) => {
  const actual = await original<Any>();
  return { ...actual, createSemanticRegistry: (deps: Any) => {
    const layer = building();
    if (!layer) return actual.createSemanticRegistry(deps);
    return operations(layer, "registry", actual.createSemanticRegistry({ ...deps, audit: boundaries(layer, "audit", deps.audit), sql: boundaries(layer, "sql", deps.sql),
      discovery: boundaries(layer, "discovery", deps.discovery), now: clock(layer, deps.now), changed: boundary(layer, "definitionChangedHook", deps.changed ?? (() => undefined)) }));
  } };
});
vi.mock("../../../ai/server/agent-platform/semantic/interpret.ts", async (original) => {
  const actual = await original<Any>();
  return { ...actual, createInterpreter: (deps: Any) => {
    const layer = building();
    if (!layer || !deps.model) return actual.createInterpreter(deps);
    return actual.createInterpreter({ model: boundary(layer, "interpreterModel", deps.model, modelCall(layer, "interpreterModelCall")) });
  } };
});
vi.mock("../../../ai/server/agent-platform/semantic/clarifications.ts", async (original) => {
  const actual = await original<Any>();
  return { ...actual, createClarifications: (deps: Any) => {
    const layer = building();
    if (!layer) return actual.createClarifications(deps);
    const contextOf = (found: Any) => found && { ...found, profiles: boundary(layer, "context.profiles", found.profiles), mapped: boundary(layer, "context.mapped", found.mapped),
      metrics: boundary(layer, "context.metrics", found.metrics) };
    return operations(layer, "clarifications", actual.createClarifications({ ...deps, audit: boundaries(layer, "audit", deps.audit), now: clock(layer, deps.now),
      context: boundary(layer, "answerContext", deps.context, contextOf), checkTransition: boundary(layer, "checkTransition", deps.checkTransition),
      evidenceFor: boundary(layer, "evidenceFor", deps.evidenceFor), changed: boundary(layer, "requestChangedHook", deps.changed ?? (() => undefined)) }));
  } };
});
vi.mock("../../../ai/server/agent-platform/semantic/retrieval.ts", async (original) => {
  const actual = await original<Any>();
  return { ...actual, createKnowledgeIndex: (deps: Any) => {
    const layer = building();
    if (!layer) return actual.createKnowledgeIndex(deps);
    layer.store = deps.vectors?.name;
    layer.vectors = () => Boolean(deps.embed && deps.vectors) && (deps.embeddingModel ? Boolean(deps.embeddingModel()) : true);
    return operations(layer, "index", actual.createKnowledgeIndex({ ...deps, audit: boundaries(layer, "audit", deps.audit), metricLive: boundary(layer, "metricLive", deps.metricLive), now: clock(layer, deps.now) }));
  } };
});
vi.mock("../../../ai/server/agent-platform/semantic/readiness.ts", async (original) => {
  const actual = await original<Any>();
  return { ...actual, createReadinessGate: (deps: Any) => {
    const layer = building();
    if (!layer) return actual.createReadinessGate(deps);
    return operations(layer, "readiness", actual.createReadinessGate({ ...deps, sql: boundaries(layer, "sql", deps.sql), discovery: boundaries(layer, "discovery", deps.discovery) }));
  } };
});
vi.mock("../../../ai/server/agent-platform/semantic/onboarding-graph.ts", async (original) => {
  const actual = await original<Any>();
  return { ...actual, createOnboardingGraph: (deps: Any) => {
    const layer = building();
    if (!layer) return actual.createOnboardingGraph(deps);
    layer.ops.push({ retry: deps.retry ?? null, configuration: "onboarding" });
    return operations(layer, "onboarding", actual.createOnboardingGraph({ ...deps, audit: boundaries(layer, "audit", deps.audit), sql: boundaries(layer, "sql", deps.sql),
      discovery: boundaries(layer, "discovery", deps.discovery), profiler: boundaries(layer, "profiler", deps.profiler), metadataAgent: boundaries(layer, "metadataAgent", deps.metadataAgent),
      hasModel: boundary(layer, "hasModel", deps.hasModel), now: clock(layer, deps.now) }));
  } };
});
vi.mock("../../../ai/server/agent-platform/semantic/analytics-graph.ts", async (original) => {
  const actual = await original<Any>();
  return { ...actual, createAnalyticsGraph: (deps: Any) => {
    const layer = building();
    if (!layer) return actual.createAnalyticsGraph(deps);
    const engine = new Proxy(deps.analytics, { get(target, key) {
      const value = Reflect.get(target, key) as Any;
      if (typeof value !== "function") return value as unknown;
      if (key === "plan") return planner(layer, (value as (context: Any) => Any).bind(target));
      return boundary(layer, `analytics.${String(key)}`, (value as (...args: Any[]) => Any).bind(target), key === "model" ? modelCall(layer, "analytics.modelCall") : undefined);
    } });
    return operations(layer, "analyticsGraph", actual.createAnalyticsGraph({ ...deps, audit: boundaries(layer, "audit", deps.audit), sql: boundaries(layer, "sql", deps.sql), analytics: engine,
      ...(deps.plan ? { plan: planner(layer, deps.plan) } : {}), mayExplain: boundary(layer, "mayExplain", deps.mayExplain), now: clock(layer, deps.now) }));
  } };
});
vi.mock("../../../ai/server/agent-platform/semantic/checkpointer.ts", async (original) => {
  const actual = await original<Any>();
  class Recorded extends actual.PlatformCheckpointSaver {
    constructor(platform: Any, now?: () => number) {
      super(platform, now);
      const layer = building();
      if (!layer) return;
      const remove = this.deleteThread.bind(this) as (thread: string) => Promise<void>;
      this.deleteThread = operation(layer, "checkpointer", "deleteThread", remove) as (thread: string) => Promise<void>;
    }
  }
  return { ...actual, PlatformCheckpointSaver: Recorded };
});

let written = 0;
afterAll(() => {
  mkdirSync(out, { recursive: true });
  for (const layer of layers.splice(0)) {
    if (!layer.ops.some((op) => op.target)) continue;
    writeFileSync(join(out, `layer-${process.pid}-${Date.now()}-${written++}.json`),
      JSON.stringify({ workspaceId: layer.platform.workspaceId, file: expect.getState().testPath, database: layer.database,
        vectorStore: layer.store ?? null, held: (globalThis as Any).ombSemanticHeld ?? null, schema: layer.schema, dead: layer.dead ?? null, ops: layer.ops,
        // Schema fingerprints are ordered by Node's collation, which the port opens from ICU itself.
        icu: process.versions.icu, locale: new Intl.Collator().resolvedOptions().locale }));
  }
});
