// Runs the Node server's own interpretation, column strategy rules, concept and pattern keys, catalog validation and
// registry schemas over what test_semantic_replay.py sends (Slice 5 step f): the oracle for the Python port's
// functions that the recordings reach only in a few shapes.
import { readFileSync } from "node:fs";

import { validateSemantics } from "../../../ai/server/agent-platform/analytics/catalog.ts";
import { looksLikeTenant, strategyFor } from "../../../ai/server/agent-platform/analytics/profiling.ts";
import { openPlatformDb } from "../../../ai/server/agent-platform/db.ts";
import { PlatformCheckpointSaver } from "../../../ai/server/agent-platform/semantic/checkpointer.ts";
import { createInterpreter } from "../../../ai/server/agent-platform/semantic/interpret.ts";
import { conceptKeyOf, createSemanticRegistry } from "../../../ai/server/agent-platform/semantic/registry.ts";
import { patternKeyOf } from "../../../ai/server/agent-platform/semantic/retrieval.ts";
import { addHeldSecretScrubber } from "../../../ai/shared/redact.ts";

/* eslint-disable @typescript-eslint/no-explicit-any -- inputs and answers are JSON the test builds and compares */
type Json = any;
const request = JSON.parse(readFileSync(0, "utf8")) as { held: [string, string]; interpret: Json[]; strategy: Json[]; keys: string[]; catalogs: Json[]; definitions: Json[]; saver: Json[]; snapshot: Json; database: string };
const [heldValue, mask] = request.held;
addHeldSecretScrubber((text) => text.split(heldValue).join(mask));
const copy = (value: unknown): Json => value === undefined ? null : JSON.parse(JSON.stringify(value));
const crash = (error: Json) => ({ crash: error?.constructor?.name ?? String(error), ...(typeof error?.status === "number" ? { status: error.status, message: error.message, issues: error.issues } : {}) });

async function interpret(given: Json) {
  const calls: Json[] = [];
  const interpreter = createInterpreter(given.reply === undefined ? {} : { model: () => (async (call: Json) => {
    calls.push(copy(call));
    if (given.reply === null) throw new Error("no model");
    return { value: call.parse(given.reply), model: "m", attempts: 1 };
  }) as Json });
  const view = (name: string) => given.views[name] ?? {};
  const context = { connectorId: given.connectorId, objects: given.objects, profiles: (name: string) => view(name).profiles ?? [], mapped: (name: string) => view(name).mapped, metrics: () => [] };
  try {
    const input = copy(given.input);
    const read = await interpreter.read(given.request, input, context);
    // The answer as it is afterwards: a filter's values are respelled in it.
    return { ok: copy(read), input, calls };
  } catch (error) { return { ...crash(error), calls }; }
}

const platform = openPlatformDb(request.database);
platform.run("UPDATE platform_meta SET value = 'ws_parity' WHERE key = 'workspace_id'");
platform.close();
const database = openPlatformDb(request.database);
const registry = createSemanticRegistry({
  platform: database, audit: { record: () => 0 } as Json, now: () => 1000, roles: { roleFor: () => "steward" } as Json,
  sql: { connector: (id: string) => id === "c1" ? { id, name: "Plant" } : null, mappingSet: () => null, listMappingSets: () => [] } as Json,
  discovery: { latest: () => request.snapshot } as Json,
});
const definitions = request.definitions.map(({ kind, body }) => {
  try { return { ok: copy(registry.propose(kind, body, "tester", { submit: true })) }; } catch (error) { return crash(error); }
});

// The checkpoint saver: each operation on the same store, what it answers.
database.db.exec("PRAGMA synchronous = OFF");
const saver = new PlatformCheckpointSaver(database, () => 7);
const saved: Json[] = [];
for (const { op, config, checkpoint, metadata, writes, task, path, thread, options } of request.saver) {
  try {
    if (op === "put") saved.push(copy(await saver.put(config, checkpoint, metadata, {})));
    else if (op === "putWrites") saved.push(copy(await saver.putWrites(config, writes, task, path ?? undefined)));
    else if (op === "getTuple") saved.push(copy(await saver.getTuple(config)));
    else if (op === "list") { const found: Json[] = []; for await (const one of saver.list(config, options)) found.push(copy(one)); saved.push(found); }
    else if (op === "compact") saved.push(copy(saver.compact(thread)));
    else saved.push(copy(await saver.deleteThread(thread)));
  } catch (error) { saved.push({ crash: (error as Json)?.constructor?.name }); }
}
database.close();

const interpreted: Json[] = [];
for (const given of request.interpret) interpreted.push(await interpret(given));
process.stdout.write(JSON.stringify({
  interpret: interpreted,
  strategy: request.strategy.map(({ column, classification, objectName }) => ({ ...strategyFor(column, classification ?? undefined, objectName ?? undefined), tenant: looksLikeTenant(column.name) })),
  keys: request.keys.map((text) => [conceptKeyOf(text), patternKeyOf(text)]),
  catalogs: request.catalogs.map((definition) => { try { return { ok: validateSemantics(definition) }; } catch (error) { return crash(error); } }),
  definitions,
  saver: saved,
}));
