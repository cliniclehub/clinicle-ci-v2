// The semantic layer over HTTP, under /api/agent-platform/semantic/. Nothing here is decided by the session's scope: every
// handler acts as the session's own principal, and the semantic layer checks that principal's right to explain, to
// approve or to manage on every call, refusing and auditing what it may not do. A member with neither right reads only
// the approved glossary and resumes only their own questions.
import { z } from "zod";

import type { AnalyticsAnswer } from "../../shared/agent-platform.ts";
import { scrubHeldSecrets } from "../../shared/redact.ts";
import { CLARIFICATION_STATUSES, DEFINITION_KINDS, DEFINITION_STATUSES } from "../../shared/semantic.ts";
import type { AgentPlatform } from "../agent-platform/platform.ts";
import { PlatformError, type Principal } from "../agent-platform/principal.ts";

const id = /^[\w-]{1,128}$/u;
const decisionInput = z.object({ comment: z.string().max(1000).optional() }).strict();
const versionDecision = z.object({ version: z.number().int().positive(), comment: z.string().max(1000).optional() }).strict();
const proposeInput = z.object({ kind: z.enum(DEFINITION_KINDS), body: z.unknown(), mappingSetId: z.string().regex(id).nullable().optional(), submit: z.boolean().optional() }).strict();
const conflictInput = z.object({ answerId: z.string().regex(id) }).strict();
const resolveInput = z.object({ query: z.string().trim().min(1).max(500) }).strict();
const feedbackInput = z.object({ queryId: z.string().regex(id), question: z.string().trim().min(1).max(1000), verdict: z.enum(["correct", "incorrect"]) }).strict();
const reviewInput = z.object({ verdict: z.enum(["correct", "incorrect"]) }).strict();
const commentOf = async (body: () => Promise<unknown>) => decisionInput.parse((await body()) ?? {}).comment ?? "";

export interface SemanticRouteContext {
  platform: AgentPlatform;
  /** The path after `semantic/`, split. */
  parts: string[];
  method: string;
  url: URL;
  body: () => Promise<unknown>;
  actor: Principal;
  /** The grants a resumed question runs with (the route adds the department rule); the authorizer's when absent. */
  grantsFor?: (botId: string) => ReturnType<AgentPlatform["authorizer"]["grantsFor"]>;
  /** What a reader may see of an answer: the route that asks decides, so resuming a question shows the same. */
  present: (answer: AnalyticsAnswer) => AnalyticsAnswer;
}

/** Answers a semantic route, or `undefined` when the path is not one. */
export async function semanticRoute(context: SemanticRouteContext): Promise<unknown | undefined> {
  const { platform, parts, method, url, body, actor } = context;
  const { semantic } = platform;
  const [area, target, action] = parts;
  const privileged = () => {
    if (semantic.roles.can(actor, "answer") || semantic.roles.can(actor, "approve")) return;
    platform.audit.record({ actor, action: "semantic.read", targetKind: "route", targetId: scrubHeldSecrets(`${method} semantic/${parts.join("/")}`).slice(0, 200), outcome: "denied" });
    throw new PlatformError(403, "Only people who explain or approve the organization's data definitions can see this.");
  };
  const oneOf = <T extends string>(value: string | null, allowed: readonly T[]): T | undefined => allowed.includes(value as T) ? value as T : undefined;

  if (area === "overview" && !target && method === "GET") return semantic.overview(actor);
  if (area === "glossary" && !target && method === "GET") {
    if (actor.workspaceId !== platform.workspaceId) throw new PlatformError(403, "This request belongs to another workspace.");
    return { concepts: semantic.registry.approvedList({ kind: "concept" }) };
  }
  if (area === "resolve" && !target && method === "POST") return semantic.resolve(resolveInput.parse(await body()).query, actor);
  if (area === "roles" && !target) {
    if (method === "GET") { semantic.roles.require(actor, "manage", { kind: "settings", id: "semantic_roles" }); return semantic.roles.get(); }
    if (method === "PUT") return semantic.roles.save(await body(), actor);
  }
  if (area === "onboarding") {
    if (!target && method === "POST") return { run: await semantic.onboarding.start(await body(), actor) };
    if (!target && method === "GET") { privileged(); return { runs: semantic.onboarding.list(Number(url.searchParams.get("limit")) || undefined) }; }
    if (target && id.test(target)) {
      if (!action && method === "GET") {
        privileged();
        const run = semantic.onboarding.get(target);
        if (!run || run.kind !== "onboarding") throw new PlatformError(404, "No such onboarding run.");
        return { run, clarifications: semantic.clarifications.list({ runId: target }), proposals: semantic.onboarding.proposals({ runId: target }) };
      }
      if (action === "retry" && method === "POST") return { run: await semantic.onboarding.retry(target, actor) };
      if (action === "cancel" && method === "POST") return { run: await semantic.onboarding.cancel(target, actor) };
      // Looks again at what the run waits for: the same as acting on one of its questions, without acting.
      if (action === "advance" && method === "POST") { privileged(); return { run: await semantic.onboarding.advance(target) }; }
    }
  }
  if (area === "proposals" && !target && method === "GET") {
    privileged();
    const connectorId = url.searchParams.get("connectorId");
    const object = url.searchParams.get("object");
    const runId = url.searchParams.get("runId");
    return { proposals: semantic.onboarding.proposals({ ...(connectorId ? { connectorId } : {}), ...(object ? { object } : {}), ...(runId ? { runId } : {}) }) };
  }
  if (area === "clarifications") {
    if (!target && method === "GET") {
      privileged();
      const status = oneOf(url.searchParams.get("status"), CLARIFICATION_STATUSES);
      return { clarifications: semantic.clarifications.list({ ...(status ? { status } : {}), limit: Number(url.searchParams.get("limit")) || 200 }) };
    }
    if (target && id.test(target)) {
      if (!action && method === "GET") {
        privileged();
        const request = semantic.clarifications.get(target);
        if (!request) throw new PlatformError(404, "No such question.");
        return { clarification: request, definitions: request.definitionIds.flatMap((definitionId) => semantic.registry.get(definitionId) ?? []) };
      }
      if (action === "answer" && method === "POST") {
        const { request, answer, definitions, duplicate, runs } = await semantic.answer(target, await body(), actor);
        return { clarification: request, answer, definitions, duplicate, runs };
      }
      if ((action === "approve" || action === "reject") && method === "POST") {
        const { request, definitions, runs } = await semantic.decideClarification(target, action === "approve", actor, await commentOf(body));
        return { clarification: request, definitions, runs };
      }
      if (action === "resolve-conflict" && method === "POST") {
        const { request, runs } = await semantic.resolveConflict(target, conflictInput.parse(await body()).answerId, actor);
        return { clarification: request, runs };
      }
      if (action === "cancel" && method === "POST") {
        const { request, runs } = await semantic.cancelClarification(target, actor);
        return { clarification: request, runs };
      }
    }
  }
  if (area === "definitions") {
    if (!target && method === "GET") {
      privileged();
      const kind = oneOf(url.searchParams.get("kind"), DEFINITION_KINDS);
      const status = oneOf(url.searchParams.get("status"), DEFINITION_STATUSES);
      const connectorId = url.searchParams.get("connectorId");
      // A status names any version that holds it: a definition that went stale is listed even if a later proposal was rejected.
      return { definitions: semantic.registry.list({ ...(kind ? { kind } : {}), ...(status ? { status, latest: false } : {}), ...(connectorId ? { connectorId } : {}) }) };
    }
    if (!target && method === "POST") {
      const input = proposeInput.parse(await body());
      return { definition: semantic.propose(input.kind, input.body, actor, { ...(input.mappingSetId ? { mappingSetId: input.mappingSetId } : {}), ...(input.submit ? { submit: true } : {}) }) };
    }
    if (target && id.test(target)) {
      if (!action && method === "GET") return semantic.definition(target, actor);
      if ((action === "approve" || action === "reject") && method === "POST") {
        const input = versionDecision.parse(await body());
        return semantic.decideDefinition(target, input.version, action === "approve", actor, input.comment ?? "");
      }
      if (action === "submit" && method === "POST") return { definition: semantic.registry.submit(target, actor) };
      if (action === "deprecate" && method === "POST") return { definition: semantic.registry.deprecate(target, actor, await commentOf(body)) };
      if (action === "revalidate" && method === "POST") return { definition: semantic.registry.revalidate(target, actor, await commentOf(body)) };
    }
  }
  if (area === "examples") {
    if (!target && method === "GET") { privileged(); return { examples: semantic.index.examples({ limit: Number(url.searchParams.get("limit")) || 200 }) }; }
    if (target && id.test(target) && action === "review" && method === "POST") {
      semantic.roles.require(actor, "answer", { kind: "semantic_example", id: target });
      return { example: semantic.index.reviewExample(target, reviewInput.parse(await body()).verdict, actor, true) };
    }
  }
  if (area === "feedback" && !target && method === "POST") return { example: semantic.feedback(feedbackInput.parse(await body()), actor) };
  if (area === "documents" && !target && method === "POST") return semantic.addDocument(await body(), actor);
  // The vector index (Milvus): where it stands, and an administrator's sync, retry, repair and rebuild.
  if (area === "index") {
    if (!target && method === "GET") return semantic.indexStatus(actor);
    const chosen = oneOf(target ?? null, ["sync", "retry", "repair", "reindex"] as const);
    if (chosen && !action && method === "POST") return semantic.indexAction(chosen, actor);
  }
  // Reads the connection's structure again and says which approved definitions no longer match it.
  if (area === "revalidate" && target && id.test(target) && !action && method === "POST") {
    semantic.roles.require(actor, "manage", { kind: "sql_connector", id: target });
    const taken = await platform.discovery.snapshot(target, actor);
    return { snapshot: { id: taken.snapshot.id, fingerprint: taken.snapshot.fingerprint }, unchanged: taken.unchanged, diff: taken.diff, impact: taken.impact,
      stale: semantic.registry.list({ connectorId: target, status: "stale", latest: false }).map(({ id: definitionId, kind, staleReason }) => ({ id: definitionId, kind, reason: staleReason })) };
  }
  if (area === "runs" && target && id.test(target)) {
    const run = semantic.runs.get(target);
    const owner = semantic.runs.actorOf(target);
    const mine = Boolean(run && owner && owner.id === actor.id && owner.workspaceId === actor.workspaceId);
    if (!action && method === "GET") {
      if (!run || (!mine && !(semantic.roles.can(actor, "answer") || semantic.roles.can(actor, "approve")))) throw new PlatformError(404, "No such run.");
      return { run };
    }
    // A question that waited for the data team, continued by the person who asked it, with the grants they hold now.
    if (action === "resume" && method === "POST") {
      const answer = await semantic.resumeAsk(target, actor, context.grantsFor ?? ((botId) => platform.authorizer.grantsFor(actor, botId)));
      return context.present(answer);
    }
  }
  return undefined;
}
