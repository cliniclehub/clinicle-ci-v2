// Workflow A: bringing a connection's approved views into the semantic registry, as a LangGraph state machine.
//
//   discover_schema → profile_data → load_existing_memory → infer_semantics → validate_proposals → detect_ambiguities → route
//     nothing left to ask:  finalize                         (what is approved is reused; nobody is asked again)
//     a meaning is missing: await_clarification (interrupt) → apply_answers → route
//     answers await a data owner: await_approval (interrupt) → apply_answers → route
//     a view cannot be read or fenced: recorded as blocked, with the reason; nothing is made up for it
//     a step fails: retried when the failure is passing, else the run stops as failed with its diagnostics kept
//
// Every step is the platform's own deterministic code except infer_semantics, which asks the model for descriptions and
// can be skipped entirely. The run's state holds ids, names of views and counts; values and rows stay in the profile
// tables and never enter a checkpoint. A checkpoint is written after every step, so a run waiting on a person, or cut
// short by a restart, continues from where it was.
import { Annotation, Command, END, START, StateGraph, interrupt } from "@langchain/langgraph";

import type { SqlMappingDefinition } from "../../../shared/agent-platform.ts";
import { scrubHeldSecrets } from "../../../shared/redact.ts";
import type { EvidenceRef, RunOutcome, SemanticProposal, SemanticRun } from "../../../shared/semantic.ts";
import type { Discovery } from "../analytics/discovery.ts";
import { objectFingerprint } from "../analytics/discovery.ts";
import type { MetadataAgent } from "../analytics/metadata-agent.ts";
import { ModelError } from "../analytics/ollama.ts";
import type { Profiler } from "../analytics/profiling.ts";
import type { Audit } from "../audit.ts";
import type { PlatformDb } from "../db.ts";
import { PlatformError, type Principal } from "../principal.ts";
import type { SqlConnectors } from "../sql-connectors.ts";
import { sqlObjectKey } from "../sql-guard.ts";
import { detect, type Finding } from "./ambiguity.ts";
import type { PlatformCheckpointSaver } from "./checkpointer.ts";
import type { Clarifications } from "./clarifications.ts";
import type { SemanticRegistry } from "./registry.ts";
import { ONBOARDING_WAIT_DAYS, type RunStore } from "./runs.ts";

const last = <T>(initial: () => T) => Annotation<T>({ reducer: (_previous, next) => next, default: initial });
const State = Annotation.Root({
  runId: last(() => ""), connectorId: last(() => ""), objects: last<string[]>(() => []), mappingSetId: last<string | null>(() => null),
  sampleRows: last(() => 10_000), useModel: last(() => true),
  snapshotId: last(() => ""), fingerprint: last(() => ""), present: last<string[]>(() => []), proposals: last<Record<string, string>>(() => ({})),
  blocked: last<Array<{ subject: string; reason: string }>>(() => []), warnings: last<string[]>(() => []), reused: last(() => 0), proposed: last(() => 0),
  clarificationIds: last<string[]>(() => []), route: last(() => ""), rediscovered: last(() => false), waits: last(() => 0),
  outcome: last<RunOutcome | null>(() => null),
});
type GraphState = typeof State.State;

/** A failure that may pass on its own: the server did not answer, a timeout, a model that is loading. */
export const transient = (error: unknown) => (error instanceof ModelError && ["unavailable", "timeout", "http"].includes(error.category))
  || (error instanceof PlatformError && !(error instanceof ModelError) && [502, 503, 504].includes(error.status));

export type OnboardingGraph = ReturnType<typeof createOnboardingGraph>;

export function createOnboardingGraph(deps: {
  platform: PlatformDb; audit: Audit; sql: SqlConnectors; discovery: Discovery; profiler: Profiler; metadataAgent: MetadataAgent; registry: SemanticRegistry;
  clarifications: Clarifications; runs: RunStore; checkpointer: PlatformCheckpointSaver; hasModel: () => boolean; now?: () => number;
  /** How often a passing failure is tried again, and how long to wait first. Tests shorten the wait. */
  retry?: { maxAttempts: number; initialInterval: number };
}) {
  const { platform, audit, sql, discovery, profiler, metadataAgent, registry, clarifications, runs } = deps;
  const now = deps.now ?? Date.now;
  const ws = platform.workspaceId;
  const retryPolicy = { maxAttempts: deps.retry?.maxAttempts ?? 3, initialInterval: deps.retry?.initialInterval ?? 500, backoffFactor: 2, jitter: false, retryOn: transient, logWarning: false };
  const failures = new Map<string, { node: string; attempts: number }>();

  /** The person the run acts for: whoever started it. Read from the run, so a restart loses nothing. */
  const actorOf = (state: GraphState): Principal => {
    const actor = runs.actorOf(state.runId);
    if (!actor || actor.workspaceId !== ws) throw new PlatformError(403, "This run belongs to another workspace.");
    return actor;
  };
  const step = <Update>(name: string, fn: (state: GraphState) => Promise<Update> | Update) => async (state: GraphState): Promise<Update> => {
    const started = performance.now();
    const known = failures.get(state.runId);
    failures.set(state.runId, { node: name, attempts: known?.node === name ? known.attempts + 1 : 1 });
    try {
      const update = await fn(state);
      failures.delete(state.runId);
      return update;
    } finally {
      runs.measure(state.runId, name, performance.now() - started);
    }
  };
  /** The catalog whose approved content counts as already known for these views. */
  const catalogFor = (state: GraphState): SqlMappingDefinition | null => {
    const id = state.mappingSetId ?? state.present.map((object) => registry.targetFor(state.connectorId, object)).find(Boolean) ?? null;
    return id ? sql.approvedMappingSet(id)?.definition ?? sql.mappingSet(id)?.definition ?? null : null;
  };
  const evidenceFor = (state: GraphState, object: string): EvidenceRef[] => [
    { kind: "schema_snapshot", id: state.snapshotId, version: state.fingerprint.slice(0, 16) },
    ...(profiler.profiledAt(state.snapshotId, object) ? [{ kind: "profile" as const, id: `${state.snapshotId}:${object}`, version: profiler.profiledAt(state.snapshotId, object)! }] : []),
    ...(state.proposals[object] ? [{ kind: "proposal" as const, id: state.proposals[object]! }] : []),
  ];
  function findings(state: GraphState): { proposals: SemanticProposal[]; findings: Array<Finding & { object: string }> } {
    const snapshot = discovery.get(state.snapshotId);
    const catalog = catalogFor(state);
    const all: SemanticProposal[] = [];
    const found: Array<Finding & { object: string }> = [];
    for (const name of state.present) {
      const object = snapshot?.objects.find((entry) => sqlObjectKey(entry.name) === sqlObjectKey(name));
      if (!object) continue;
      const proposal = state.proposals[name] ? metadataAgent.get(state.proposals[name]!) : null;
      const detected = detect({
        tenantId: ws, connectorId: state.connectorId, fingerprint: objectFingerprint(object), object, profiles: profiler.get(state.snapshotId, object.name),
        proposal: proposal ? { id: proposal.id, model: proposal.provenance.model, value: proposal.proposal } : null, catalog, evidence: evidenceFor(state, object.name), runId: state.runId, now: now(),
      });
      all.push(...detected.proposals);
      found.push(...detected.findings.map((finding) => ({ ...finding, object: object.name })));
    }
    return { proposals: all, findings: found };
  }

  async function discoverSchema(state: GraphState): Promise<Partial<GraphState>> {
    const actor = actorOf(state);
    const taken = await discovery.snapshot(state.connectorId, actor);
    const byKey = new Map(taken.snapshot.objects.map((object) => [sqlObjectKey(object.name), object.name]));
    const present = state.objects.flatMap((name) => byKey.get(sqlObjectKey(name)) ?? []);
    // A view that cannot be read is said so; nothing is inferred about it.
    const blocked = state.objects.filter((name) => !byKey.has(sqlObjectKey(name)))
      .map((name) => ({ subject: name, reason: `${name} is not a view this connection's login can read. Grant the login SELECT on it, or check its name.` }));
    return { snapshotId: taken.snapshot.id, fingerprint: taken.snapshot.fingerprint, present: [...new Set(present)], blocked: [...state.blocked.filter(({ subject }) => !state.objects.includes(subject)), ...blocked] };
  }

  async function profileData(state: GraphState): Promise<Partial<GraphState>> {
    const actor = actorOf(state);
    const blocked = [...state.blocked];
    const present: string[] = [];
    for (const object of state.present) {
      // The same snapshot is the same structure: a profile taken under it is reused.
      if (profiler.get(state.snapshotId, object).length) { present.push(object); continue; }
      try {
        await profiler.profile(state.snapshotId, object, { sampleRows: state.sampleRows, topValues: 20, timeoutMs: 30_000 }, actor);
        present.push(object);
      } catch (error) {
        // A view that cannot be read within one tenant's rows is not profiled across tenants: it waits for its row filter.
        if (error instanceof PlatformError && [403, 409, 422].includes(error.status)) blocked.push({ subject: object, reason: scrubHeldSecrets(error.message).slice(0, 400) });
        else throw error;
      }
    }
    return { present, blocked };
  }

  function loadExistingMemory(state: GraphState): Partial<GraphState> {
    const catalog = catalogFor(state);
    const keys = new Set(state.present.map(sqlObjectKey));
    const approved = registry.approvedList({ connectorId: state.connectorId }).filter((definition) => definition.object && keys.has(sqlObjectKey(definition.object))).length;
    const carried = (catalog?.metrics ?? []).filter(({ object, governed }) => keys.has(sqlObjectKey(object)) && !governed).length
      + (catalog?.statusMappings ?? []).filter(({ object }) => keys.has(sqlObjectKey(object))).length;
    return { reused: approved + carried };
  }

  async function inferSemantics(state: GraphState): Promise<Partial<GraphState>> {
    if (!state.useModel || !deps.hasModel()) return { proposals: {} };
    const actor = actorOf(state);
    const proposals: Record<string, string> = {};
    const warnings = [...state.warnings];
    // A proposal that already exists for the same evidence is returned without a model call, and costs this run nothing.
    const known = new Set(metadataAgent.list(state.snapshotId).map(({ id }) => id));
    for (const object of state.present) {
      for (let attempt = 1; ; attempt++) {
        try {
          const proposed = await metadataAgent.propose(state.snapshotId, object, actor);
          proposals[object] = proposed.id;
          if (!known.has(proposed.id)) runs.measure(state.runId, "infer_semantics", 0, { calls: proposed.provenance.calls ?? proposed.provenance.attempts, promptTokens: proposed.provenance.promptTokens ?? 0, outputTokens: proposed.provenance.outputTokens ?? 0 });
          break;
        } catch (error) {
          if (transient(error) && attempt < (deps.retry?.maxAttempts ?? 3)) continue;
          // Descriptions are a convenience. Without them the run still finds what must be asked, and says the model failed.
          warnings.push(`The model could not describe ${object} (${error instanceof ModelError ? error.category : "error"}): ${error instanceof Error ? scrubHeldSecrets(error.message).slice(0, 200) : "no answer"}`);
          audit.record({ actor, action: "semantic.onboarding.model", targetKind: "semantic_run", targetId: state.runId, outcome: "error", detail: { object, category: error instanceof ModelError ? error.category : "error", attempts: attempt } });
          break;
        }
      }
    }
    return { proposals, warnings };
  }

  function validateProposals(state: GraphState): Partial<GraphState> {
    const { proposals } = findings(state);
    platform.transaction(() => {
      for (const proposal of proposals) {
        platform.run(`INSERT INTO semantic_proposals (id, workspace_id, proposal_key, connector_id, object_name, column_name, requires_clarification, validation_status, payload_json, run_id, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(workspace_id, proposal_key) DO UPDATE SET requires_clarification = excluded.requires_clarification,
          validation_status = excluded.validation_status, payload_json = excluded.payload_json, run_id = excluded.run_id
          WHERE semantic_proposals.workspace_id = :ws`,
        proposal.id, ws, proposal.id, proposal.sourceId, proposal.object, proposal.columnName, Number(proposal.requiresClarification), proposal.validationStatus, JSON.stringify(proposal), state.runId, proposal.createdAt);
      }
    });
    return { proposed: proposals.length };
  }

  function detectAmbiguities(state: GraphState): Partial<GraphState> {
    const actor = actorOf(state);
    const ids = new Set(state.clarificationIds);
    for (const finding of findings(state).findings) {
      // "Not known" and "skip for now" are answers too: the question is not put again until it is due.
      if (clarifications.setAside({ ambiguityType: finding.type, subject: finding.subject, context: finding.context })) continue;
      const { request } = clarifications.open({ subject: finding.subject, ambiguityType: finding.type, question: finding.question, why: finding.why, options: finding.options, context: finding.context, runId: state.runId }, actor);
      ids.add(request.id);
    }
    return { clarificationIds: [...ids] };
  }

  function route(state: GraphState): Partial<GraphState> {
    const requests = state.clarificationIds.flatMap((id) => clarifications.get(id) ?? []);
    const open = requests.filter(({ status }) => ["open", "answered", "conflict"].includes(status)).map(({ id }) => id);
    const pending = requests.filter(({ status }) => status === "pending_approval").map(({ id }) => id);
    runs.update(state.runId, { summary: { reused: state.reused, proposed: state.proposed, clarifications: open, pendingApprovals: pending, blocked: state.blocked, warnings: state.warnings } });
    return { route: open.length ? "await_clarification" : pending.length ? "await_approval" : "finalize" };
  }

  function awaitClarification(state: GraphState): Partial<GraphState> {
    interrupt({ waiting: "clarification" });
    return { waits: state.waits + 1 };
  }
  function awaitApproval(state: GraphState): Partial<GraphState> {
    interrupt({ waiting: "approval" });
    return { waits: state.waits + 1 };
  }

  /** After someone answered or decided: if the connection's structure changed while the run waited, it is read again
   * once before the run goes on, so nothing is concluded from views as they no longer are. */
  function applyAnswers(state: GraphState): Partial<GraphState> {
    const latest = discovery.latest(state.connectorId);
    if (latest && latest.fingerprint !== state.fingerprint && !state.rediscovered) {
      return { route: "rediscover", rediscovered: true, warnings: [...state.warnings, "The connection's structure changed while this run waited; it was read again."] };
    }
    return { route: "continue" };
  }

  function finalize(state: GraphState): Partial<GraphState> {
    const requests = state.clarificationIds.flatMap((id) => clarifications.get(id) ?? []);
    const published = [...new Set(requests.filter(({ status }) => status === "resolved").flatMap(({ definitionIds }) => definitionIds))]
      .filter((id) => registry.approved(id) !== null);
    const undefined_ = requests.filter(({ status }) => ["skipped", "cancelled", "expired"].includes(status)).map(({ subject, status }) => ({ subject, reason: `Left undefined: the question was ${status === "skipped" ? "set aside" : status}.` }));
    const blocked = [...state.blocked, ...undefined_];
    // Nothing readable at all is a blocked run, not a completed one.
    const outcome: RunOutcome = state.present.length ? "completed" : "blocked";
    runs.update(state.runId, { summary: { reused: state.reused, proposed: state.proposed, clarifications: [], pendingApprovals: [], blocked, published, warnings: state.warnings } });
    return { outcome, blocked };
  }

  const routed = (state: GraphState) => state.route;
  const graph = new StateGraph(State)
    .addNode("discover_schema", step("discover_schema", discoverSchema), { retryPolicy })
    .addNode("profile_data", step("profile_data", profileData), { retryPolicy })
    .addNode("load_existing_memory", step("load_existing_memory", loadExistingMemory))
    .addNode("infer_semantics", step("infer_semantics", inferSemantics))
    .addNode("validate_proposals", step("validate_proposals", validateProposals))
    .addNode("detect_ambiguities", step("detect_ambiguities", detectAmbiguities))
    .addNode("decide_route", route)
    .addNode("await_clarification", awaitClarification)
    .addNode("await_approval", awaitApproval)
    .addNode("apply_answers", step("apply_answers", applyAnswers))
    .addNode("finalize", step("finalize", finalize))
    .addEdge(START, "discover_schema").addEdge("discover_schema", "profile_data").addEdge("profile_data", "load_existing_memory")
    .addEdge("load_existing_memory", "infer_semantics").addEdge("infer_semantics", "validate_proposals").addEdge("validate_proposals", "detect_ambiguities")
    .addEdge("detect_ambiguities", "decide_route")
    .addConditionalEdges("decide_route", routed, { await_clarification: "await_clarification", await_approval: "await_approval", finalize: "finalize" })
    .addEdge("await_clarification", "apply_answers").addEdge("await_approval", "apply_answers")
    .addConditionalEdges("apply_answers", routed, { rediscover: "discover_schema", continue: "decide_route" })
    .addEdge("finalize", END)
    .compile({ checkpointer: deps.checkpointer });

  /** One run at a time per thread: two people acting on the same run take turns. */
  const queues = new Map<string, Promise<unknown>>();
  function serial<T>(runId: string, work: () => Promise<T>): Promise<T> {
    const next = (queues.get(runId) ?? Promise.resolve()).then(work, work);
    const settled: Promise<unknown> = next.catch(() => undefined).finally(() => { if (queues.get(runId) === settled) queues.delete(runId); });
    queues.set(runId, settled);
    return next;
  }

  async function drive(runId: string, input: Partial<GraphState> | Command | null): Promise<SemanticRun> {
    return serial(runId, async () => {
      try {
        const state = await graph.invoke(input as Parameters<typeof graph.invoke>[0], { configurable: { thread_id: runId }, durability: "sync", recursionLimit: 200 }) as GraphState & { __interrupt__?: Array<{ value?: { waiting?: string } }> };
        const waiting = state.__interrupt__?.[0]?.value?.waiting;
        if (waiting) {
          deps.checkpointer.compact(runId);
          runs.update(runId, { status: waiting === "approval" ? "pending_approval" : "needs_clarification", step: waiting === "approval" ? "await_approval" : "await_clarification", error: null, expiresAt: now() + ONBOARDING_WAIT_DAYS * 86_400_000 });
        } else {
          runs.update(runId, { status: state.outcome ?? "completed", step: "finalize", error: null, expiresAt: null });
          await deps.checkpointer.deleteThread(runId);
          audit.record({ actor: runs.actorOf(runId) ?? "system", action: "semantic.onboarding.finish", targetKind: "semantic_run", targetId: runId, outcome: "allowed",
            detail: { outcome: state.outcome, reused: state.reused, proposed: state.proposed, blocked: state.blocked.length, questions: state.clarificationIds.length } });
        }
      } catch (error) {
        // The checkpoint of the last step that worked is kept, so the run can be tried again from there.
        const failure = failures.get(runId);
        failures.delete(runId);
        const category = error instanceof ModelError ? error.category : error instanceof PlatformError ? (transient(error) ? "unavailable" : error.status === 403 ? "forbidden" : "refused") : "error";
        runs.update(runId, { status: "failed", ...(failure ? { step: failure.node } : {}), error: { category, message: error instanceof Error ? scrubHeldSecrets(error.message).slice(0, 400) : "The run failed.", ...(failure ? { node: failure.node, attempts: failure.attempts } : {}) } });
        audit.record({ actor: runs.actorOf(runId) ?? "system", action: "semantic.onboarding.fail", targetKind: "semantic_run", targetId: runId, outcome: "error", detail: { category, node: failure?.node ?? null, attempts: failure?.attempts ?? null } });
      }
      return runs.get(runId)!;
    });
  }

  return {
    /** Starts a run over the named views. The same idempotency key is the same run. */
    async start(input: { connectorId: string; objects: string[]; mappingSetId?: string | null; sampleRows?: number; useModel?: boolean; idempotencyKey?: string }, actor: Principal): Promise<SemanticRun> {
      if (!sql.connector(input.connectorId)) throw new PlatformError(404, "No such SQL connection.");
      if (input.mappingSetId) {
        const set = sql.mappingSet(input.mappingSetId);
        if (!set || set.connectorId !== input.connectorId) throw new PlatformError(409, "That catalog belongs to another SQL connection.");
      }
      const objects = [...new Set(input.objects.map((name) => name.trim()).filter(Boolean))];
      const { run, created } = runs.create({ kind: "onboarding", actor, connectorId: input.connectorId, objects, mappingSetId: input.mappingSetId ?? null, ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}) });
      if (!created) return run;
      audit.record({ actor, action: "semantic.onboarding.start", targetKind: "semantic_run", targetId: run.id, outcome: "allowed", detail: { connector: input.connectorId, objects: objects.length } });
      return drive(run.id, { runId: run.id, connectorId: input.connectorId, objects, mappingSetId: input.mappingSetId ?? null, sampleRows: input.sampleRows ?? 10_000, useModel: input.useModel ?? true });
    },
    /** Continues a run that waits on people, after one of them acted. A run that is not waiting is returned as it is. */
    async advance(runId: string): Promise<SemanticRun | null> {
      const run = runs.get(runId);
      if (!run || run.kind !== "onboarding") return null;
      if (run.status !== "needs_clarification" && run.status !== "pending_approval") return run;
      return drive(runId, new Command({ resume: { at: now() } }));
    },
    /** Tries a failed run again from its last completed step. */
    async retry(runId: string, actor: Principal): Promise<SemanticRun> {
      const run = runs.get(runId);
      if (!run || run.kind !== "onboarding") throw new PlatformError(404, "No such onboarding run.");
      if (run.status !== "failed") throw new PlatformError(409, `This run is ${run.status.replace("_", " ")}, not failed.`);
      // A restored copy keeps no checkpoint (workspace-backup.ts): there is no step to go on from.
      if (!deps.checkpointer.has(runId)) throw new PlatformError(409, "This run can't be tried again. Start it again.");
      audit.record({ actor, action: "semantic.onboarding.retry", targetKind: "semantic_run", targetId: runId, outcome: "allowed", detail: { from: run.error?.node ?? null } });
      runs.update(runId, { status: "running", error: null });
      return drive(runId, null);
    },
    async cancel(runId: string, actor: Principal): Promise<SemanticRun> {
      const run = runs.get(runId);
      if (!run || run.kind !== "onboarding") throw new PlatformError(404, "No such onboarding run.");
      if (["completed", "cancelled", "expired"].includes(run.status)) return run;
      return serial(runId, async () => {
        runs.update(runId, { status: "cancelled", expiresAt: null });
        await deps.checkpointer.deleteThread(runId);
        audit.record({ actor, action: "semantic.onboarding.cancel", targetKind: "semantic_run", targetId: runId, outcome: "allowed" });
        return runs.get(runId)!;
      });
    },
    /** The typed proposals of a connection's views, newest first. Proposals are never knowledge. */
    proposals(filter: { connectorId?: string; object?: string; runId?: string } = {}): SemanticProposal[] {
      return platform.all<{ payload_json: string }>(`SELECT payload_json FROM semantic_proposals WHERE workspace_id = ?${filter.connectorId ? " AND connector_id = ?" : ""}${filter.runId ? " AND run_id = ?" : ""} ORDER BY created_at DESC LIMIT 2000`,
        ws, ...(filter.connectorId ? [filter.connectorId] : []), ...(filter.runId ? [filter.runId] : []))
        .map(({ payload_json }) => JSON.parse(payload_json) as SemanticProposal).filter((proposal) => !filter.object || sqlObjectKey(proposal.object) === sqlObjectKey(filter.object));
    },
  };
}
