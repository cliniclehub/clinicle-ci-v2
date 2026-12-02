// The governed semantic layer, assembled: who may explain and decide (roles), what is approved (registry), what is being
// asked (clarifications), what can be found (index and examples), what may run (readiness) and the two workflows that tie
// them to the existing engine. Everything a person does goes through here, so that acting on a question or a definition
// also moves along whatever was waiting for it.
import { z } from "zod";

import type { AccessTeam, AnalyticsAnswer, AnalyticsPlan, AnalyticsSettings, SchemaSnapshot } from "../../../shared/agent-platform.ts";
import { scrubHeldSecrets } from "../../../shared/redact.ts";
import { scrubTyped } from "../held-spellings.ts";
import type { AnswerInput, ClarificationRequest, DefinitionKind, EvidenceRef, IndexStatus, KnowledgeHit, MetricDefinition, SemanticDefinition, SemanticOverview, SemanticRun } from "../../../shared/semantic.ts";
import type { Analytics } from "../analytics/answers.ts";
import type { Discovery } from "../analytics/discovery.ts";
import type { MetadataAgent } from "../analytics/metadata-agent.ts";
import type { JsonModel } from "../analytics/ollama.ts";
import type { planQuestion, PlanOutcome } from "../analytics/planner.ts";
import type { Profiler } from "../analytics/profiling.ts";
import type { Audit } from "../audit.ts";
import type { Grants } from "../authorization.ts";
import type { PlatformDb } from "../db.ts";
import { audienceIncludes, PlatformError, type Principal } from "../principal.ts";
import { audienceSchema } from "../schemas.ts";
import type { SqlConnectors } from "../sql-connectors.ts";
import { sqlObjectKey } from "../sql-guard.ts";
import type { VectorStore } from "../vector-store.ts";
import { createHash } from "node:crypto";
import { createAnalyticsGraph } from "./analytics-graph.ts";
import { PlatformCheckpointSaver } from "./checkpointer.ts";
import { createClarifications } from "./clarifications.ts";
import { createInterpreter, type InterpretContext } from "./interpret.ts";
import { createOnboardingGraph } from "./onboarding-graph.ts";
import { createReadinessGate } from "./readiness.ts";
import { createSemanticRegistry } from "./registry.ts";
import { createKnowledgeIndex, type Embedder } from "./retrieval.ts";
import { createSemanticRoles } from "./roles.ts";
import { createRunStore } from "./runs.ts";

const onboardingInput = z.object({
  connectorId: z.string().regex(/^[\w-]{1,80}$/u),
  objects: z.array(z.string().trim().min(1).max(256)).min(1).max(20),
  mappingSetId: z.string().regex(/^[\w-]{1,80}$/u).nullable().optional(),
  sampleRows: z.number().int().min(1).max(100_000).optional(),
  useModel: z.boolean().optional(),
  idempotencyKey: z.string().regex(/^[\w.:-]{1,120}$/u).optional(),
  /** Who a catalog created by this onboarding is granted to, and its name. Absent: nobody, until an administrator says. */
  audience: audienceSchema.optional(),
  catalogName: z.string().trim().min(1).max(100).optional(),
}).strict();
const documentInput = z.object({ title: z.string().trim().min(1).max(200), text: z.string().min(1).max(400_000), source: z.string().trim().min(1).max(300), version: z.string().trim().min(1).max(80) }).strict();

export type SemanticLayer = ReturnType<typeof createSemanticLayer>;

export function createSemanticLayer(deps: {
  platform: PlatformDb; audit: Audit; sql: SqlConnectors; discovery: Discovery; profiler: Profiler; metadataAgent: MetadataAgent; analytics: Analytics;
  settings: () => AnalyticsSettings; teams: () => readonly AccessTeam[];
  /** A clinic role's grant of this mapping set to this principal, beside its audience (SPEC-P34 P4 §3.2). */
  granted?: (principal: Principal, mappingSetId: string) => boolean;
  /** The model for reading free-text explanations, or null when none is configured. */
  model?: () => JsonModel | null;
  embed?: Embedder;
  /** The vector database of the glossary index (Milvus). Without it the index matches words only. */
  vectors?: VectorStore;
  embeddingModel?: () => string | null;
  collectionPrefix?: string;
  /** Run the index queue and the housekeeping by themselves, on timers. Off in tests, which run them by hand. */
  background?: boolean;
  /** The planner the analytics graph calls; the catalog search index wraps the plain planner when it is on. */
  plan?: (context: Parameters<typeof planQuestion>[0]) => Promise<PlanOutcome & { interpreted?: Array<{ said: string; as: string; column: string; score: number }> }>;
  retry?: { maxAttempts: number; initialInterval: number };
  now?: () => number;
}) {
  const { platform, audit, sql, discovery, profiler } = deps;
  const now = deps.now ?? Date.now;
  const ws = platform.workspaceId;
  const roles = createSemanticRoles({ platform, audit, teams: deps.teams, now });
  const checkpointer = new PlatformCheckpointSaver(platform, now);
  const runs = createRunStore(platform, now);
  // The registry, the questions and the index refer to each other: a decision settles a question, and both change what
  // can be found. They are tied here, after all three exist.
  const hooks: { definition?: (definition: SemanticDefinition, event: Parameters<NonNullable<Parameters<typeof createSemanticRegistry>[0]["changed"]>>[1]) => void; request?: (request: ClarificationRequest) => void } = {};
  const registry = createSemanticRegistry({ platform, audit, sql, discovery, roles, now, changed: (definition, event) => hooks.definition?.(definition, event) });
  const interpreter = createInterpreter(deps.model ? { model: deps.model } : {});

  function contextFor(request: ClarificationRequest, _actor: Principal): InterpretContext | null {
    const connectorId = request.context.connectorId ?? (sql.listConnectors().length === 1 ? sql.listConnectors()[0]!.id : undefined);
    const snapshot = connectorId ? discovery.latest(connectorId) : null;
    if (!connectorId || !snapshot) return null;
    const target = (object: string) => { const id = registry.targetFor(connectorId, object); return id ? sql.mappingSet(id) : null; };
    return {
      connectorId, objects: snapshot.objects, profiles: (object) => profiler.get(snapshot.id, snapshot.objects.find(({ name }) => sqlObjectKey(name) === sqlObjectKey(object))?.name ?? object),
      mapped: (object) => target(object)?.definition.objects.find(({ name }) => sqlObjectKey(name) === sqlObjectKey(object)),
      metrics: (object) => (target(object)?.definition.metrics ?? []).filter((metric) => sqlObjectKey(metric.object) === sqlObjectKey(object)),
    };
  }

  /** A transition rule against the rows it will read, before anyone is asked to approve it. */
  async function checkTransition(connectorId: string, object: string, rule: MetricDefinition["metric"]["transition"] & object, actor: Principal, said: string): Promise<{ evidence: EvidenceRef | null; issues: string[]; followUp?: string }> {
    const snapshot = discovery.latest(connectorId);
    if (!snapshot) return { evidence: null, issues: [], followUp: "Read this connection's schema first, so the rule can be checked against its rows." };
    let found: Awaited<ReturnType<Profiler["transitionEvidence"]>>;
    try {
      found = await profiler.transitionEvidence(snapshot.id, object, rule, { sampleRows: 50_000, timeoutMs: 30_000 }, actor);
    } catch (error) {
      if (error instanceof PlatformError && error.status < 500) return { evidence: null, issues: [], followUp: `${error.message} The rule cannot be checked until then.` };
      throw error;
    }
    const issues: string[] = [];
    const share = (count: number) => `${count} of ${found.sampled} sampled rows`;
    if (!found.sampled) issues.push(`${object} returned no rows to check this rule against.`);
    if (found.nullEntity) issues.push(`${share(found.nullEntity)} have no ${rule.entity}; they belong to no transition.`);
    if (found.nullState) issues.push(`${share(found.nullState)} have no ${rule.state}; an empty state is never the state before or after.`);
    if (found.nullTime) issues.push(`${share(found.nullTime)} have no ${rule.orderBy}; they cannot be placed in order.`);
    if (found.repeatedRows) issues.push(`${share(found.repeatedRows)} repeat another row exactly; ${rule.duplicates === "collapse" ? "repeats count as one event" : "each repeat counts as its own event"}.`);
    const evidence: EvidenceRef = { kind: "validation", id: `transition:${sqlObjectKey(object)}`, version: snapshot.fingerprint.slice(0, 16),
      note: `sampled ${found.sampled}, entities ${found.entities}, no entity ${found.nullEntity}, no state ${found.nullState}, no time ${found.nullTime}, tied moments ${found.tiedMoments}, repeated rows ${found.repeatedRows}` };
    // Two states at one moment for one entity: the order of those rows decides whether a transition happened.
    const settled = Boolean(rule.tieBreakers?.length) || /\bno tie-?break|order(?:ed)? by (?:the )?state|any order\b/iu.test(said);
    if (found.tiedMoments && !settled) {
      return { evidence, issues, followUp: `In ${found.tiedMoments} ${found.tiedMoments === 1 ? "case" : "cases"} one ${rule.entity} has two different ${rule.state} values at the same ${rule.orderBy}, so the order of those rows decides the count. Which column orders rows that share a moment (for example an event id)? Say "no tie-breaker" to order them by ${rule.state}.` };
    }
    if (found.tiedMoments) issues.push(`${found.tiedMoments} moments hold two states for one ${rule.entity}; they are ordered by ${rule.tieBreakers?.length ? rule.tieBreakers.join(", ") : rule.state}.`);
    return { evidence, issues };
  }

  const clarifications = createClarifications({
    platform, audit, roles, registry, interpreter, context: contextFor, checkTransition, now,
    evidenceFor: (connectorId, object) => {
      const snapshot = discovery.latest(connectorId);
      if (!snapshot) return [];
      const at = object ? profiler.profiledAt(snapshot.id, snapshot.objects.find(({ name }) => sqlObjectKey(name) === sqlObjectKey(object))?.name ?? object) : null;
      return [{ kind: "schema_snapshot", id: snapshot.id, version: snapshot.fingerprint.slice(0, 16) }, ...(at ? [{ kind: "profile" as const, id: `${snapshot.id}:${object}`, version: at }] : [])];
    },
    changed: (request) => hooks.request?.(request),
  });
  // A queued index job starts a pass shortly after, without the person who approved something waiting for Milvus.
  const timers: { soon?: ReturnType<typeof setTimeout>; tick?: ReturnType<typeof setInterval> } = {};
  let lastSweep = 0;
  const syncSoon = () => {
    if (!deps.background || timers.soon) return;
    timers.soon = setTimeout(() => { delete timers.soon; void index.sync().catch(() => undefined); }, 200);
    timers.soon.unref?.();
  };
  const index = createKnowledgeIndex({
    platform, audit, registry, clarifications: () => clarifications, now, ...(deps.embed ? { embed: deps.embed } : {}),
    ...(deps.vectors ? { vectors: deps.vectors } : {}), ...(deps.embeddingModel ? { embeddingModel: deps.embeddingModel } : {}),
    ...(deps.collectionPrefix ? { collectionPrefix: deps.collectionPrefix } : {}), queued: syncSoon,
    metricLive: (mappingSetId, metricId) => Boolean(sql.approvedMappingSet(mappingSetId)?.definition.metrics?.some(({ id }) => id === metricId)),
  });
  hooks.definition = (definition, event) => {
    index.definitionChanged(definition, event);
    clarifications.definitionChanged(definition.id);
    // What was learned from a metric that no longer stands stops answering questions.
    if (definition.kind === "metric" && definition.mappingSetId && ["stale", "deprecated", "rejected"].includes(event)) index.staleExamples(definition.mappingSetId, (definition.body as MetricDefinition).metric.id);
  };
  hooks.request = (request) => index.clarificationChanged(request);

  const readiness = createReadinessGate({ sql, discovery, registry });
  const onboarding = createOnboardingGraph({
    platform, audit, sql, discovery, profiler, metadataAgent: deps.metadataAgent, registry, clarifications, runs, checkpointer, now,
    hasModel: () => Boolean(deps.settings().model) || Boolean(deps.model?.()), ...(deps.retry ? { retry: deps.retry } : {}),
  });
  const graph = createAnalyticsGraph({
    audit, sql, analytics: deps.analytics, registry, readiness, clarifications, index, runs, checkpointer, now, ...(deps.plan ? { plan: deps.plan } : {}),
    mayExplain: (principal) => roles.can(principal, "answer"),
  });

  /** The onboarding runs that wait on this question, moved along. */
  async function advance(requestIds: readonly string[]): Promise<SemanticRun[]> {
    const runIds = [...new Set(requestIds.flatMap((id) => clarifications.get(id)?.runId ?? []))];
    const moved: SemanticRun[] = [];
    for (const runId of runIds) { const run = await onboarding.advance(runId); if (run) moved.push(run); }
    return moved;
  }
  const requestsOf = (definitionId: string) => platform.all<{ id: string }>("SELECT id FROM clarification_requests WHERE workspace_id = ? AND definition_ids_json LIKE ?", ws, `%"${definitionId}"%`).map(({ id }) => id);
  /** A verified example for every question that led to an approved metric: the asker's own words now resolve to it. */
  function learn(request: ClarificationRequest, actor: Principal) {
    for (const definitionId of request.definitionIds) {
      const definition = registry.approved(definitionId);
      if (!definition || definition.kind !== "metric" || !definition.mappingSetId) continue;
      const metricId = (definition.body as MetricDefinition).metric.id;
      for (const question of request.context.askedQuestions ?? []) {
        const plan: AnalyticsPlan = { mappingSetId: definition.mappingSetId, metric: metricId, filters: [], time: { preset: "all_time" } };
        index.recordExample({ question, plan, definitionId, clarificationId: request.id, status: "verified" }, actor);
      }
    }
  }

  /** What a caller is told about the vector index after a change: whether anything is still waiting to reach it. */
  const indexing = (): Pick<IndexStatus, "vectors" | "pending" | "retryable" | "failed"> => { const { vectors, pending, processing, retryable, failed } = index.status(); return { vectors, pending: pending + processing, retryable, failed }; };

  return {
    roles, registry, clarifications, index, runs, readiness, checkpointer,
    onboarding: {
      /** Starts onboarding of a connection's views. An administrator's to start: it reads structure and profiles data. */
      async start(input: unknown, actor: Principal): Promise<SemanticRun> {
        roles.require(actor, "manage", { kind: "semantic_run", id: "new" });
        const parsed = onboardingInput.safeParse(input);
        if (!parsed.success) throw new PlatformError(400, "Name the connection and one to twenty views to onboard.", parsed.error.issues.slice(0, 10).map(({ path, message }) => ({ path: path.join("."), message })));
        const { mappingSetId, sampleRows, useModel, idempotencyKey, audience, catalogName, ...rest } = parsed.data;
        if (audience) registry.setCatalogDefaults(rest.connectorId, { audience, ...(catalogName ? { name: catalogName } : {}) }, actor);
        return onboarding.start({ ...rest, ...(mappingSetId ? { mappingSetId } : {}), ...(sampleRows ? { sampleRows } : {}), ...(useModel === undefined ? {} : { useModel }), ...(idempotencyKey ? { idempotencyKey } : {}) }, actor);
      },
      get: (id: string) => runs.get(id),
      list: (limit?: number) => runs.list({ kind: "onboarding", ...(limit ? { limit } : {}) }),
      advance: (id: string) => onboarding.advance(id),
      retry(id: string, actor: Principal) { roles.require(actor, "manage", { kind: "semantic_run", id }); return onboarding.retry(id, actor); },
      cancel(id: string, actor: Principal) { roles.require(actor, "manage", { kind: "semantic_run", id }); return onboarding.cancel(id, actor); },
      proposals: onboarding.proposals,
    },
    /** A deleted bot's data questions: the record of each, and the run and saved progress of one that waits. */
    forgetBot(botId: string) {
      const asked = "SELECT run_id FROM analytics_queries WHERE workspace_id = ? AND bot_id = ? AND run_id IS NOT NULL";
      // The `_py` tables are the Python app's checkpoints (checkpoint.py): only it makes them.
      for (const table of ["graph_writes", "graph_checkpoints", "graph_writes_py", "graph_checkpoints_py"]) {
        if (platform.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table)) platform.run(`DELETE FROM ${table} WHERE workspace_id = ? AND thread_id IN (${asked})`, ws, ws, botId);
      }
      platform.run(`DELETE FROM semantic_runs WHERE workspace_id = ? AND id IN (${asked})`, ws, ws, botId);
      platform.run("DELETE FROM analytics_queries WHERE workspace_id = ? AND bot_id = ?", ws, botId);
    },
    /** A question through the trusted pipeline. */
    ask: graph.ask,
    resumeAsk: graph.resume,
    /** A person's answer to a question, and whatever was waiting on it moved along. */
    async answer(id: string, input: AnswerInput | unknown, actor: Principal) {
      const result = await clarifications.answer(id, input, actor);
      const moved = await advance([id]);
      return { ...result, request: clarifications.get(id)!, runs: moved };
    },
    async resolveConflict(id: string, answerId: string, actor: Principal) {
      const request = await clarifications.resolveConflict(id, answerId, actor);
      return { request, runs: await advance([id]) };
    },
    /** An approver's decision on everything proposed from a question. */
    async decideClarification(id: string, approve: boolean, actor: Principal, comment = "") {
      const result = clarifications.decide(id, approve, actor, comment);
      if (approve && result.request.status === "resolved") learn(result.request, actor);
      return { ...result, runs: await advance([id]), index: indexing() };
    },
    /** An approver's decision on one definition. */
    async decideDefinition(id: string, version: number, approve: boolean, actor: Principal, comment = "") {
      const definition = registry.decide(id, version, approve, actor, comment);
      const linked = requestsOf(id);
      if (approve) for (const requestId of linked) { const request = clarifications.get(requestId); if (request?.status === "resolved") learn(request, actor); }
      return { definition, runs: await advance(linked), index: indexing() };
    },
    async cancelClarification(id: string, actor: Principal) {
      const request = clarifications.cancel(id, actor);
      return { request, runs: await advance([id]) };
    },
    /** After a connection's structure changed: what was approved against the old structure is marked, and said. */
    schemaChanged(connectorId: string, snapshot: SchemaSnapshot, actor: Principal | string) {
      return registry.markStale(connectorId, snapshot, actor);
    },
    /**
     * What the organization knows about a word or a question. Approved concepts are the organization's shared glossary and
     * every member may read them. A metric, a stored-code meaning or an example is shown only to someone the catalog it
     * lives in is granted to, or who explains or approves definitions; an open question only to those people.
     */
    async resolve(query: string, actor: Principal): Promise<{ hits: KnowledgeHit[] }> {
      if (actor.workspaceId !== ws) throw new PlatformError(403, "This request belongs to another workspace.");
      const privileged = roles.can(actor, "answer") || roles.can(actor, "approve");
      const readable = (mappingSetId: string | undefined | null) => { const set = mappingSetId ? sql.approvedMappingSet(mappingSetId) : null; return Boolean(set && (audienceIncludes(set.audience, actor, deps.teams()) || deps.granted?.(actor, set.id) === true)); };
      const asked = scrubTyped(query);
      const hits = (await index.search(asked.slice(0, 500), { limit: 12 })).filter((hit) => {
        if (hit.kind === "concept") return true;
        if (hit.kind === "clarification" || hit.kind === "document") return privileged;
        const mappingSetId = hit.ref.mappingSetId ?? (hit.ref.definitionId ? registry.approved(hit.ref.definitionId)?.mappingSetId : null);
        return privileged || readable(mappingSetId);
      });
      audit.record({ actor, action: "semantic.resolve", targetKind: "semantic_index", targetId: createHash("sha256").update(asked).digest("hex").slice(0, 16), outcome: "allowed", detail: { hits: hits.length } });
      return { hits };
    },
    /** A person's verdict on an answer they were given: the question becomes an example of the metric that answered it. */
    feedback(input: { queryId: string; question: string; verdict: "correct" | "incorrect" }, actor: Principal) {
      const row = platform.get<{ question_hash: string; plan_json: string | null; principal_id: string; status: string; definition_id: string | null }>(
        "SELECT question_hash, plan_json, principal_id, status, definition_id FROM analytics_queries WHERE workspace_id = ? AND id = ?", ws, input.queryId);
      const privileged = roles.can(actor, "answer");
      if (!row || (row.principal_id !== actor.id && !privileged)) throw new PlatformError(404, "No answer of yours has that id.");
      if (row.status !== "answered" || !row.plan_json) throw new PlatformError(409, "Only an answered question can be an example.");
      // The answer was recorded for the question as it was masked then: the same as now, or not masked at all.
      const given = [input.question.trim(), scrubHeldSecrets(input.question).trim(), scrubTyped(input.question.trim()).trim()];
      if (!given.some((question) => createHash("sha256").update(question.slice(0, 1000)).digest("hex").slice(0, 16) === row.question_hash)) throw new PlatformError(400, "That is not the question this answer was given to.");
      const example = index.recordExample({ question: input.question.trim(), plan: JSON.parse(row.plan_json) as AnalyticsPlan, definitionId: row.definition_id, queryId: input.queryId, status: "candidate" }, actor);
      if (!example) throw new PlatformError(422, "This question has no words an example could be found by.");
      return index.reviewExample(example.id, input.verdict, actor, privileged);
    },
    addDocument(input: unknown, actor: Principal) {
      roles.require(actor, "answer", { kind: "semantic_document", id: "new" });
      const parsed = documentInput.safeParse(input);
      if (!parsed.success) throw new PlatformError(400, "Send a title, the text, where it comes from and its version.");
      return index.addDocument(parsed.data, actor);
    },
    /** What a person sees of the semantic layer: everything for those who explain or decide, the approved glossary for the rest. */
    overview(actor: Principal): SemanticOverview {
      if (actor.workspaceId !== ws) throw new PlatformError(403, "This request belongs to another workspace.");
      const can = { answer: roles.can(actor, "answer"), approve: roles.can(actor, "approve"), manage: roles.can(actor, "manage") };
      const privileged = can.answer || can.approve;
      const definitions = privileged ? registry.list() : registry.approvedList({ kind: "concept" });
      return {
        roles: can.manage ? roles.get() : { stewards: { everyone: false, teams: [], people: [] }, approvers: { everyone: false, teams: [], people: [] }, fourEyes: roles.get().fourEyes },
        can, definitions: definitions.slice(0, 500),
        clarifications: privileged ? clarifications.list({ limit: 200 }) : [],
        runs: privileged ? runs.list({ kind: "onboarding", limit: 30 }) : [],
        examples: privileged ? index.examples({ limit: 200 }) : [],
        counts: privileged ? { ...registry.counts(), openClarifications: clarifications.counts() } : { approved: definitions.length, proposed: 0, pendingApproval: 0, openClarifications: 0, blocked: 0, stale: 0 },
        ...(privileged ? { index: index.status() } : {}),
      };
    },
    definition(id: string, actor: Principal) {
      const privileged = roles.can(actor, "answer") || roles.can(actor, "approve");
      const definition = privileged ? registry.get(id) : registry.approved(id);
      if (!definition || (!privileged && definition.kind !== "concept")) throw new PlatformError(404, "No such definition.");
      return { definition, versions: privileged ? registry.versions(id) : [definition], history: privileged ? registry.history(id) : [] };
    },
    /** A correction or a new definition proposed directly, by someone who may explain. It is a proposal like any other. */
    propose(kind: DefinitionKind, body: unknown, actor: Principal, options: { mappingSetId?: string | null; submit?: boolean } = {}) {
      roles.require(actor, "answer", { kind: "semantic_definition", id: "new" });
      return registry.propose(kind, body, actor, { evidence: [{ kind: "answer", id: "direct", note: `Proposed directly by ${actor.email ?? actor.id}` }], ...options });
    },
    /** The vector index, for those who explain or approve: where it stands and what has not completed. */
    indexStatus(actor: Principal) {
      if (!roles.can(actor, "answer") && !roles.can(actor, "approve")) roles.require(actor, "manage", { kind: "semantic_index", id: ws });
      return { status: index.status(), jobs: index.jobs() };
    },
    /** An administrator's hand on the vector index: run the queue now, retry what was given up on, check it against Milvus, or rebuild it. */
    async indexAction(action: "sync" | "retry" | "repair" | "reindex", actor: Principal) {
      roles.require(actor, "manage", { kind: "semantic_index", id: ws });
      if (action === "reindex") return { result: await index.reindex(actor), status: index.status() };
      const retried = action === "retry" ? index.retryFailed() : 0;
      let repaired: { orphans: number; missing: number } | undefined;
      if (action === "repair") {
        try { repaired = await index.repair(); } catch (error) { throw new PlatformError(503, `The vector index could not be checked: ${error instanceof Error ? error.message : "Milvus did not answer"}.`); }
      }
      const result = await index.sync({ force: true });
      audit.record({ actor, action: `semantic.index.${action}`, targetKind: "semantic_index", targetId: ws, outcome: "allowed", detail: { ...result, retried, ...repaired } });
      return { result, status: index.status(), ...(repaired ? { repaired } : {}) };
    },
    /** held-stored.ts: the glossary's vectors made from a value held since (DECISIONS 107). */
    purgeHeld: (holds: (value: unknown) => boolean) => index.purgeHeld(holds),
    /** Housekeeping: expired questions and runs, checkpoints of runs that are gone, and index jobs that are due. */
    async sweep(): Promise<{ expiredQuestions: number; expiredRuns: number; removedRuns: number }> {
      const expiredQuestions = clarifications.sweep();
      const { expired, removed } = runs.sweep();
      for (const id of [...expired, ...removed]) await checkpointer.deleteThread(id);
      index.forgetJobs();
      // A pass records its own failures on the jobs and in the audit log; a model or a Milvus that is down fails nothing here.
      await index.sync();
      lastSweep = now();
      return { expiredQuestions, expiredRuns: expired.length, removedRuns: removed.length };
    },
    /** After a restart nothing is lost and nothing needs replaying: waiting runs continue when a person acts. The index
     * is brought in line with the registry in case the two were written apart, and (in a running server) the queue and
     * the housekeeping keep going on a timer from here. */
    start() {
      index.rebuild();
      if (deps.background && !timers.tick) {
        // What Milvus holds is compared with what it should hold once, then the queue is run whenever something waits.
        void index.repair().catch(() => undefined).then(() => index.sync()).catch(() => undefined);
        timers.tick = setInterval(() => {
          if (now() - lastSweep > 6 * 3_600_000) void this.sweep().catch(() => undefined);
          else { const { pending, retryable } = index.status(); if (pending || retryable) void index.sync().catch(() => undefined); }
        }, 60_000);
        timers.tick.unref?.();
      }
      return runs.list({ limit: 200 }).filter(({ status }) => status === "needs_clarification" || status === "pending_approval").length;
    },
    /** Stops the timers `start` set. */
    stop() {
      if (timers.soon) clearTimeout(timers.soon);
      if (timers.tick) clearInterval(timers.tick);
      delete timers.soon; delete timers.tick;
    },
    /** Asking through the graph with fresh grants, for resuming over HTTP. */
    grantsNeeded: (run: SemanticRun) => run.kind === "analytics",
  };
}

export type { Grants, AnalyticsAnswer };
