// Runs the Node server's own semantic modules (agent-platform/semantic: runs, roles, clarifications, ambiguity,
// readiness, and the three schemas they take) over what test_semantic_parity.py sends (Slice 5 step f). The Node code is
// the oracle the Python port (clinicle_app/agentplatform/semantic) is checked against.
//
// A scenario is a list of operations on two scratch platform databases Node makes: this one is written here, the other
// by the port. Each operation answers its result or error, the rows the store then holds, and every call it made to
// what is not ported (the registry, the interpreter, the answer's context, the transition check, the evidence, the
// audit log, the change listener), in order, with what each answered and the statements the stand-in registry wrote,
// so the port is held to the same calls and replays the same answers. UUIDs are counted, and the clock is the
// operation's.
import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { copyFileSync, readFileSync } from "node:fs";

import { selfDescribing } from "../../../ai/server/agent-platform/analytics/metadata-agent.ts";
import { nameTokens } from "../../../ai/server/agent-platform/analytics/profiling.ts";
import { openPlatformDb } from "../../../ai/server/agent-platform/db.ts";
import { PlatformError } from "../../../ai/server/agent-platform/principal.ts";
import { audienceSchema, metricFilterSchema, transitionRuleSchema } from "../../../ai/server/agent-platform/schemas.ts";
import { detect, relationshipCandidates } from "../../../ai/server/agent-platform/semantic/ambiguity.ts";
import { createClarifications } from "../../../ai/server/agent-platform/semantic/clarifications.ts";
import { createReadinessGate } from "../../../ai/server/agent-platform/semantic/readiness.ts";
import { createSemanticRoles } from "../../../ai/server/agent-platform/semantic/roles.ts";
import { createRunStore } from "../../../ai/server/agent-platform/semantic/runs.ts";
import { addHeldSecretScrubber } from "../../../ai/shared/redact.ts";

/* eslint-disable @typescript-eslint/no-explicit-any -- operations and answers are JSON the test builds and compares */
type Json = any;
interface Op { target: "runs" | "roles" | "clarifications"; method: string; args: Json[]; now: number; script?: Json }
interface Scenario { ts: string; py: string; teams: Json[]; checks: boolean; evidence: boolean; quiet?: boolean; ops: Op[] }
interface Request { held: [string, string]; scenarios?: Scenario[]; ambiguity?: Json[]; relationships?: Json[]; readiness?: Json[]; names?: string[]; values?: string[]; schemas?: Array<{ schema: string; value: unknown }> }

let uuids = 0;
crypto.randomUUID = (() => `00000000-0000-4000-8000-${String(++uuids).padStart(12, "0")}`) as typeof crypto.randomUUID;
syncBuiltinESMExports();

const request = JSON.parse(readFileSync(0, "utf8")) as Request;
const [heldValue, mask] = request.held;
addHeldSecretScrubber((text) => text.split(heldValue).join(mask));

const copy = <T>(value: T): T => value === undefined ? value : JSON.parse(JSON.stringify(value)) as T;
const failure = (error: unknown) => error instanceof PlatformError
  ? { status: error.status, message: error.message, ...(error.issues === undefined ? {} : { issues: error.issues }) }
  : { crash: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
const TABLES = ["semantic_runs", "clarification_requests", "clarification_answers", "platform_settings", "semantic_definitions"];

let template: string | undefined;

/** A copy of one store Node made, with the workspace id the test uses (making each store anew takes seconds of disk
 * waits). */
function scratch(location: string): void {
  if (!template) {
    const first = openPlatformDb(location);
    first.run("UPDATE platform_meta SET value = 'ws_parity' WHERE key = 'workspace_id'");
    first.close();
    template = location;
  } else copyFileSync(template, location);
}

async function scenario(given: Scenario) {
  scratch(given.py);
  scratch(given.ts);
  const platform = openPlatformDb(given.ts);
  // Every row here is this workspace's ('ws_parity'), so the workspace filter the store's checker asks for keeps them all.
  const ws = platform.workspaceId;
  uuids = 0; // after the stores took theirs
  platform.db.exec("PRAGMA synchronous = OFF");
  let clock = 0;
  const now = () => clock;
  let calls: Json[] = [];
  let script: Json = {};
  const note = (dep: string, args: unknown[], out?: unknown) => { calls.push({ dep, args: copy(args), out: copy(out) }); return out; };
  const audit = { record: (event: Json) => { note("audit", [event]); return 0; }, prune: () => 0, list: () => [] };
  const teams = () => given.teams;
  const runs = createRunStore(platform, now);
  const roles = createSemanticRoles({ platform, audit, teams, now });

  // The stand-in registry: definitions kept as rows of the real table, so a rolled-back transaction takes them too.
  const definition = (id: string) => {
    const row = platform.get<{ id: string; version: number; kind: string; status: string; body_json: string }>("SELECT id, version, kind, status, body_json FROM semantic_definitions WHERE workspace_id = ? AND id = ? ORDER BY version DESC", ws, id);
    return row ? { id: row.id, version: row.version, kind: row.kind, status: row.status, body: JSON.parse(row.body_json) as unknown } : null;
  };
  let thrown = 0;
  const registryCall = (dep: string, args: unknown[], statements: Array<[string, Array<string | number>]>, answer: () => unknown) => {
    const entry: Json = { dep, args: copy(args), sql: statements };
    calls.push(entry);
    if (script.throws?.dep === dep && ++thrown >= script.throws.at) { entry.sql = []; entry.throw = { status: 409, message: "The stand-in registry refused." }; throw new PlatformError(409, entry.throw.message); }
    for (const [sql, params] of statements) platform.run(sql, ...params);
    entry.out = copy(answer());
    return copy(entry.out);
  };
  const registry = {
    get: (id: string) => note("registry.get", [id], definition(id)) as Json,
    propose: (kind: string, body: unknown, actor: unknown, options: unknown) => {
      const id = `def_${crypto.randomUUID()}`;
      const status = script.proposed?.shift() ?? "pending_approval";
      return registryCall("registry.propose", [kind, body, actor, options], [["INSERT INTO semantic_definitions (id, version, workspace_id, kind, identity_key, status, body_json, body_hash, created_by, created_at) VALUES (?, 1, ?, ?, ?, ?, ?, 'h', 'stand-in', ?)",
        [id, ws, kind, id, status, JSON.stringify(body), clock]]], () => definition(id));
    },
    decide: (id: string, version: number, approve: boolean, actor: unknown, comment: string) => registryCall("registry.decide", [id, version, approve, actor, comment],
      [["UPDATE semantic_definitions SET status = ? WHERE workspace_id = ? AND id = ? AND version = ?", [approve ? "approved" : "rejected", ws, id, version]]], () => definition(id)),
  };
  const clarifications = createClarifications({
    platform, audit, roles, registry: registry as Json, now,
    interpreter: { read: async (asked: unknown, input: unknown, context: unknown) => note("interpreter.read", [asked, input, context], script.readings?.shift() ?? { status: "invalid", drafts: [], issues: ["no reading"], reader: "patterns" }) && copy(calls.at(-1).out) } as Json,
    context: (asked, actor) => note("context", [asked, actor], script.context === undefined ? null : script.context) as Json,
    ...(given.checks ? { checkTransition: async (connectorId: string, object: string, rule: unknown, actor: unknown, said: string) => { note("checkTransition", [connectorId, object, rule, actor, said], script.check ?? { evidence: null, issues: [] }); return copy(calls.at(-1).out) as Json; } } : {}),
    ...(given.evidence ? { evidenceFor: (connectorId: string, object: string | undefined) => note("evidenceFor", [connectorId, object], script.source ?? []) as Json } : {}),
    changed: (changed) => { note("changed", [changed]); },
  });

  const ids = (sql: string, ...params: string[]) => platform.all<{ id: string }>(sql, ...params).map(({ id }) => id);
  const pools: Record<string, (extra?: string) => string[]> = {
    run: () => ids("SELECT id FROM semantic_runs WHERE workspace_id = ? ORDER BY rowid", ws),
    last_run: () => ids("SELECT id FROM semantic_runs WHERE workspace_id = ? ORDER BY rowid DESC LIMIT 1", ws),
    clr: () => ids("SELECT id FROM clarification_requests WHERE workspace_id = ? ORDER BY rowid", ws),
    last: () => ids("SELECT id FROM clarification_requests WHERE workspace_id = ? ORDER BY rowid DESC LIMIT 1", ws),
    conflict: () => ids("SELECT id FROM clarification_requests WHERE workspace_id = ? AND status = 'conflict' ORDER BY rowid", ws),
    pending: () => ids("SELECT id FROM clarification_requests WHERE workspace_id = ? AND status = 'pending_approval' ORDER BY rowid", ws),
    ans: (request_) => ids("SELECT id FROM clarification_answers WHERE workspace_id = ? AND request_id = ? ORDER BY rowid", ws, request_ ?? ""),
    def: () => ids("SELECT id FROM semantic_definitions WHERE workspace_id = ? ORDER BY rowid", ws),
  };
  const results: Json[] = [];
  const held = new Map<string, string>();
  for (const op of given.ops) {
    clock = op.now;
    calls = [];
    script = copy(op.script) ?? {};
    thrown = 0;
    // `{pick, of}` names one of the ids there are now; `same` the first argument's.
    const args: Json[] = [];
    for (const arg of op.args) {
      if (arg && typeof arg === "object" && typeof arg.of === "string") {
        const preferred = pools[arg.of]!(args[0] as string);
        const pool = preferred.length ? preferred : pools[arg.of === "ans" ? "def" : "clr"]!();
        args.push(pool.length ? pool[(arg.pick as number) % pool.length] : "missing");
      } else args.push(arg);
    }
    const outcome: Json = { args };
    try {
      if (op.method === "registryStatus") {
        platform.run("UPDATE semantic_definitions SET status = ? WHERE workspace_id = ? AND id = ?", args[1] as string, ws, args[0] as string);
        clarifications.definitionChanged(args[0] as string);
      } else {
        const store = ({ runs, roles, clarifications } as Json)[op.target];
        outcome.result = copy(await store[op.method](...args));
      }
    } catch (error) {
      outcome.error = failure(error);
    }
    outcome.calls = calls;
    // Only the tables this operation changed; the rest hold what they held. A quiet scenario sends them at its end.
    if (!given.quiet || op === given.ops.at(-1)) outcome.tables = Object.fromEntries(TABLES.flatMap((table) => {
      const rows = platform.all(`SELECT * FROM ${table} WHERE workspace_id = ? ORDER BY rowid`, ws);
      const text = JSON.stringify(rows);
      if (held.get(table) === text) return [];
      held.set(table, text);
      return [[table, rows]];
    }));
    results.push(outcome);
  }
  platform.close();
  return results;
}

function readiness(data: Json) {
  const registry = {
    approved: (id: string) => data.definitions[id]?.approved,
    get: (id: string) => data.definitions[id]?.latest,
    versions: (id: string) => data.definitions[id]?.versions ?? [],
  };
  const gate = createReadinessGate({
    sql: { approvedMappingSet: () => data.mappingSet } as Json,
    discovery: { latest: (connectorId: string) => connectorId === data.mappingSet?.connectorId ? data.snapshot : null } as Json,
    registry: registry as Json,
  });
  return gate.check(data.catalog, data.metricId, data.timed);
}

const SCHEMAS: Record<string, { safeParse(value: unknown): Json }> = { audience: audienceSchema, filter: metricFilterSchema, transition: transitionRuleSchema };
const attempt = (fn: () => unknown) => { try { return { ok: copy(fn()) }; } catch (error) { return { crash: error instanceof Error ? error.name : String(error) }; } };

const scenarios: Json[] = [];
for (const given of request.scenarios ?? []) scenarios.push(await scenario(given));
process.stdout.write(JSON.stringify({
  scenarios,
  ambiguity: (request.ambiguity ?? []).map((input) => attempt(() => detect(input))),
  relationships: (request.relationships ?? []).map((objects) => attempt(() => relationshipCandidates(objects))),
  readiness: (request.readiness ?? []).map((data) => attempt(() => readiness(data))),
  names: (request.names ?? []).map((name) => nameTokens(name)),
  values: (request.values ?? []).map((value) => selfDescribing(value)),
  schemas: (request.schemas ?? []).map(({ schema, value }) => {
    const parsed = SCHEMAS[schema]!.safeParse(value);
    return parsed.success ? { data: parsed.data } : { issues: parsed.error.issues.map(({ path, message }: Json) => ({ path: path.join("."), message })) };
  }),
}));
