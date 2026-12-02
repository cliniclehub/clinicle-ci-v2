import { z } from "zod";

import { BOT_TYPES, CAPABILITY_TYPES, builderCapabilityMode, builderDefaults, type ActionView, type AnalyticsAnswer, type PlatformBotDetail, type PlatformBotSummary, type PlatformPerson, type SqlAgentSummary, type WorkflowRunView } from "../../shared/agent-platform.ts";
import { scrubHeldSecrets } from "../../shared/redact.ts";
import type { AgentPlatform } from "../agent-platform/platform.ts";
import { KNOWLEDGE_SPACES_UNAVAILABLE } from "../agent-platform/knowledge-spaces.ts";
import { PlatformError, principalLabel, type Principal } from "../agent-platform/principal.ts";
import { ownerOrAdmin, type RequestAuth } from "../request-auth.ts";
import { userError, userErrorFields } from "../user-errors.ts";
import { semanticRoute } from "./agent-platform-semantic.ts";
import { PASS, type RouteHandler } from "./table.ts";

const PREFIX = "/api/agent-platform/";
const id = /^[\w-]{1,128}$/u;

export interface AgentPlatformRouteDeps {
  platform: AgentPlatform;
  principalOf(auth: RequestAuth): Principal;
  sessionLive?(id: string): boolean;
  bots(): Array<{ id: string; name: string; description: string; hidden?: boolean }>;
  people(): PlatformPerson[];
  /** Knowledge Base libraries: bots whose library holds documents. */
  libraries(): Array<{ botId: string; name: string; documents: number }>;
  /** Who may use the bot today, from its existing sharing, for "start from current settings". */
  currentAudience(botId: string): { everyone: boolean; people: string[] };
  /** A clinic server's department rule for the SQL Agent panel (merge R5): null lets the person ask this bot. */
  dataRefusal?(auth: RequestAuth, botId: string): { bot: string; department: string } | null;
  /** R2, a shared clinic: an administrator sees their own workflow runs, action requests and clarification questions in
   * full, and of everyone else's only that they exist and their status (no goal, summary, error, checkpoint or asked words). */
  ownOnly?(): boolean;
}

/** The panel's department refusal: a 409 the app words itself (serverError.data.department). */
export class DataDepartmentRefusal extends Error {
  readonly refusal: { bot: string; department: string };
  constructor(refusal: { bot: string; department: string }) { super("data_department"); this.refusal = refusal; }
}

/** Every `askedQuestions` (a clarification's askers' own words) taken out of a semantic answer. */
function withoutAskedQuestions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutAskedQuestions);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "askedQuestions").map(([key, entry]) => [key, withoutAskedQuestions(entry)]));
}

const stateInput = z.object({ state: z.enum(["active", "disabled", "archived"]) }).strict();
const baseVersion = z.number().int().positive().nullable().optional();
const draftInput = z.object({ config: z.unknown(), note: z.string().max(500).optional(), baseVersion }).strict();
const publishInput = z.object({ baseVersion }).strict();
const versionInput = z.object({ version: z.number().int().positive() }).strict();
const simulateInput = z.object({ person: z.string().min(1).max(320) }).strict();
const noteInput = z.object({ note: z.string().max(500).optional() }).strict();
const profileInput = z.object({
  object: z.string().min(1).max(256), sampleRows: z.number().int().min(1).max(100_000).default(10_000), topValues: z.number().int().min(1).max(50).default(20),
  classifications: z.record(z.string().max(256), z.enum(["internal", "confidential", "restricted"])).optional(),
  /** A tenant fence to profile within (analytics/profiling.ts ProfilePolicy.rowFilter). */
  rowFilter: z.object({ column: z.string().min(1).max(256), source: z.enum(["workspace", "person_email"]) }).strict().optional(),
}).strict();
const proposeInput = z.object({ object: z.string().min(1).max(256), force: z.boolean().optional() }).strict();
const acceptInput = z.object({
  mappingSetId: z.string().max(80).optional(), name: z.string().trim().min(1).max(100).optional(), includeSynonyms: z.boolean().optional(),
  time: z.object({ column: z.string().min(1).max(256), storedAs: z.enum(["utc", "local"]), timezone: z.string().min(1).max(64) }).strict().optional(),
  rowFilter: z.object({ column: z.string().min(1).max(256), source: z.enum(["workspace", "person_email"]) }).strict().optional(),
  audience: z.object({ everyone: z.boolean(), teams: z.array(z.string().max(80)).max(32), people: z.array(z.string().max(254)).max(500) }).strict().optional(),
}).strict();
const suggestionInput = z.object({ mappingSetId: z.string().regex(/^[\w-]{1,80}$/u), kind: z.enum(["value", "metric", "column"]), ref: z.string().min(1).max(600), phrase: z.string().min(1).max(60) }).strict();
const askInput = z.object({ botId: z.string().regex(id), question: z.string().trim().min(1).max(1000), conversationId: z.string().regex(/^[\w-]{1,80}$/u) }).strict();

/** Whether these routes count the reader an administrator. A session's scopes are a snapshot: an administrator the host
 * no longer counts as one (a clinic's disabled admin, until their session ends) is not one here. Elsewhere a session's
 * principal is admin exactly when its scopes say so. */
export const isPlatformAdmin = (auth: RequestAuth, actor: Principal) => ownerOrAdmin(auth) && (auth.kind !== "session" || actor.admin);

export function createAgentPlatformRoutes(deps: AgentPlatformRouteDeps): RouteHandler {
  const { platform } = deps;
  const ownOnly = () => deps.ownOnly?.() === true;
  const runAsSeen = (run: WorkflowRunView, actor: Principal): WorkflowRunView => !ownOnly() || platform.engine.principalOf(run.id)?.id === actor.id ? run
    : { ...run, requestedBy: "", goal: "", error: null, steps: run.steps.map((step) => ({ ...step, error: null })) };
  const actionAsSeen = (action: ActionView, actor: Principal): ActionView => !ownOnly() || platform.actions.principalOf(action.id)?.id === actor.id ? action
    : { ...action, summary: "", requestedBy: "", heldField: undefined };

  function summary(bot: { id: string; name: string; description: string }): PlatformBotSummary {
    const draft = platform.registry.draft(bot.id);
    const publication = platform.registry.publication(bot.id);
    const published = publication ? platform.registry.version(bot.id, publication.version) : null;
    const config = (draft ?? published)?.config;
    return {
      id: bot.id, name: bot.name, description: bot.description, botType: config?.botType ?? null,
      publishedVersion: publication?.version ?? null, state: publication?.state ?? null, draftVersion: draft?.version ?? null,
      orchestratorId: config?.orchestratorId ?? null,
    };
  }

  function detail(botId: string): PlatformBotDetail {
    const bot = deps.bots().find(({ id: botIdentity }) => botIdentity === botId);
    if (!bot) throw new PlatformError(404, "No such bot.");
    const publication = platform.registry.publication(botId);
    return { ...summary(bot), draft: platform.registry.draft(botId), published: publication ? platform.registry.version(botId, publication.version) : null };
  }

  function principalFor(key: string): Principal {
    const person = deps.people().find((entry) => entry.key === key || entry.email === key.toLowerCase());
    if (!person) throw new PlatformError(404, "Choose a person from the list.");
    if (person.key === "owner") return { workspaceId: platform.workspaceId, kind: "owner", id: "owner", email: null, admin: true };
    return { workspaceId: platform.workspaceId, kind: "person", id: person.key, email: person.email, admin: person.admin };
  }

  function fromCurrentSettings(botId: string, actor: Principal) {
    const policy = platform.builderPolicy.view(actor);
    const config = builderDefaults("custom", policy);
    const audience = deps.currentAudience(botId);
    config.access = { everyone: audience.everyone, teams: [], people: audience.people };
    const spaces = platform.spaces.list().filter(({ sources }) => sources.some(({ libraryBotId }) => libraryBotId === botId));
    if (spaces.length && builderCapabilityMode(policy, "rag") === "publish") {
      config.botType = "document";
      config.capabilities.rag = { ...config.capabilities.rag, enabled: true, knowledgeSpaceIds: spaces.map(({ id: spaceId }) => spaceId) };
    }
    return config;
  }

  async function admin(path: string, method: string, body: () => Promise<unknown>, actor: Principal, auth: RequestAuth): Promise<unknown> {
    const parts = path.slice(PREFIX.length).split("/");
    const [area, target, action] = parts;
    if (area === "builder-policy" && !target) {
      if (method === "GET") return platform.builderPolicy.view(actor);
      if (method === "PUT") return platform.builderPolicy.save(actor, await body());
    }
    if (area === "builder-templates" && !target && method === "PUT") {
      const input = await body();
      if (auth.kind === "session" && deps.sessionLive?.(auth.session.id) === false) throw new PlatformError(401, "This session has ended.");
      return platform.builderPolicy.saveTemplates(deps.principalOf(auth), input);
    }
    if (area === "capability-types" && method === "GET") {
      const policy = platform.builderPolicy.view(actor);
      return { types: CAPABILITY_TYPES.filter(({ key }) => builderCapabilityMode(policy, key) !== "hidden"),
        defaults: Object.fromEntries(BOT_TYPES.map((type) => [type, builderDefaults(type, policy)])) };
    }
    if (area === "overview" && method === "GET") {
      return {
        workspaceId: platform.workspaceId,
        builderPolicy: platform.builderPolicy.view(actor),
        bots: deps.bots().filter(({ hidden }) => !hidden).map(summary),
        spaces: platform.spaces.list(), connectors: platform.sql.listConnectors(), mappingSets: platform.sql.listMappingSets(),
        tools: platform.actions.listTools(), teams: platform.teams.list(), people: deps.people(), libraries: deps.libraries(),
      };
    }
    if (area === "bots" && target && id.test(target)) {
      if (!action && method === "GET") return detail(target);
      if (action === "draft" && method === "PUT") {
        const input = draftInput.parse(await body());
        platform.registry.saveDraft(target, input.config, actor, input.note ?? "", input.baseVersion);
        return detail(target);
      }
      if (action === "draft" && method === "DELETE") { platform.registry.discardDraft(target, actor); return detail(target); }
      if (action === "from-current" && method === "POST") {
        platform.registry.saveDraft(target, fromCurrentSettings(target, actor), actor, "Drafted from the bot's current settings");
        return detail(target);
      }
      if (action === "validate" && method === "POST") { platform.registry.validate(target, actor); return detail(target); }
      if (action === "publish" && method === "POST") { platform.registry.publish(target, actor, publishInput.parse((await body()) ?? {}).baseVersion); return detail(target); }
      if (action === "rollback" && method === "POST") { platform.registry.rollback(target, versionInput.parse(await body()).version, actor); return detail(target); }
      if (action === "state" && method === "POST") { platform.registry.setState(target, stateInput.parse(await body()).state, actor); return detail(target); }
      if (action === "versions" && method === "GET") return { versions: platform.registry.versions(target) };
      if (action === "published" && method === "GET") return { published: platform.registry.published(target) };
      if (action === "simulate" && method === "POST") return platform.authorizer.simulate(principalFor(simulateInput.parse(await body()).person), target);
    }
    if (area === "knowledge-spaces") {
      if (!target && method === "GET") return { spaces: platform.spaces.list(true) };
      // V2: no V1 Knowledge Base retrieval, so a space could never answer (agent-platform/knowledge-spaces.ts).
      if (method === "POST" || method === "PUT") throw new PlatformError(501, KNOWLEDGE_SPACES_UNAVAILABLE);
      if (target && method === "DELETE") { platform.spaces.archive(target, actor); return { ok: true }; }
    }
    if (area === "libraries" && target && id.test(target) && method === "GET") return { documents: platform.spaces.libraryOutline(target) };
    if (area === "sql") {
      const [, kind, item, verb] = parts;
      if (kind === "connectors") {
        if (!item && method === "GET") return { connectors: platform.sql.listConnectors() };
        if (!item && method === "POST") return platform.sql.saveConnector(await body(), actor);
        if (item && !verb && method === "PUT") return platform.sql.saveConnector(await body(), actor, item);
        if (item && verb === "test" && method === "POST") return platform.sql.test(item, actor);
        if (item && verb === "discover" && method === "POST") return { objects: await platform.sql.discover(item, actor) };
        if (item && (verb === "disable" || verb === "enable") && method === "POST") { platform.sql.setConnectorDisabled(item, verb === "disable", actor); return platform.sql.connector(item); }
        if (item && verb === "check" && method === "POST") return { checks: await platform.sql.checkConnection(item, actor) };
        if (item && verb === "snapshots" && method === "POST") return platform.discovery.snapshot(item, actor);
        if (item && verb === "snapshots" && method === "GET") return { snapshots: platform.discovery.list(item) };
      }
      if (kind === "snapshots" && item) {
        const snapshot = platform.discovery.get(item);
        if (!snapshot) throw new PlatformError(404, "No such schema snapshot.");
        if (!verb && method === "GET") return { snapshot, impact: platform.discovery.impact(snapshot.connectorId, snapshot.objects) };
        if (verb === "profile" && method === "POST") {
          const input = profileInput.parse(await body());
          return { profiles: await platform.profiler.profile(item, input.object, { sampleRows: input.sampleRows, topValues: input.topValues, timeoutMs: 30_000, ...(input.classifications ? { classifications: input.classifications } : {}), ...(input.rowFilter ? { rowFilter: input.rowFilter } : {}) }, actor) };
        }
        if (verb === "profiles" && method === "GET") return { profiles: platform.profiler.get(item, String(parts[4] ?? "")) };
        if (verb === "propose" && method === "POST") {
          const input = proposeInput.parse(await body());
          return platform.metadataAgent.propose(item, input.object, actor, input.force ? { force: true } : {});
        }
      }
      if (kind === "proposals") {
        if (!item && method === "GET") return { proposals: platform.metadataAgent.list() };
        if (item && verb === "accept" && method === "POST") {
          const input = acceptInput.parse(await body());
          return platform.metadataAgent.accept(item, actor, {
            ...(input.mappingSetId ? { mappingSetId: input.mappingSetId } : {}), ...(input.name ? { name: input.name } : {}), ...(input.includeSynonyms ? { includeSynonyms: true } : {}),
            ...(input.time ? { time: input.time } : {}), ...(input.rowFilter ? { rowFilter: input.rowFilter } : {}), ...(input.audience ? { audience: input.audience } : {}),
          });
        }
        if (item && verb === "reject" && method === "POST") { platform.metadataAgent.reject(item, actor); return { ok: true }; }
      }
      if (kind === "mapping-sets") {
        if (!item && method === "GET") return { mappingSets: platform.sql.listMappingSets() };
        if (!item && method === "POST") return platform.sql.saveMappingSet(await body(), actor);
        if (item && !verb && method === "PUT") return platform.sql.saveMappingSet(await body(), actor, item);
        if (item && verb === "approve" && method === "POST") {
          const approved = platform.sql.approveMappingSet(item, actor, noteInput.parse(await body() ?? {}).note ?? "");
          // The new version's entries are embedded in the background, so the first question does not wait for them. A
          // model that is off or down is recorded by the index; approval never depends on it.
          if (platform.valueIndex.status().model) void platform.valueIndex.build(item, actor).catch(() => undefined);
          return approved;
        }
        if (item && verb === "index" && method === "GET") return platform.valueIndex.status(item);
        if (item && verb === "index" && method === "POST") return platform.valueIndex.build(item, actor);
        if (item && verb === "retire" && method === "POST") { platform.sql.retireMappingSet(item, actor, noteInput.parse(await body() ?? {}).note ?? ""); return platform.sql.mappingSet(item); }
      }
    }
    if (area === "tools") {
      if (!target && method === "GET") return { tools: platform.actions.listTools() };
      if (!target && method === "POST") return platform.actions.saveTool(await body(), actor);
      if (target && !action && method === "PUT") return platform.actions.saveTool(await body(), actor, target);
      if (target && (action === "disable" || action === "enable") && method === "POST") { platform.actions.setToolDisabled(target, action === "disable", actor); return platform.actions.tool(target); }
    }
    if (area === "teams") {
      if (!target && method === "GET") return { teams: platform.teams.list() };
      if (!target && method === "POST") return platform.teams.save(await body(), actor);
      if (target && method === "PUT") return platform.teams.save(await body(), actor, target);
      if (target && method === "DELETE") { platform.archiveTeam(target, actor); return { ok: true }; }
    }
    if (area === "people" && method === "GET") return { people: deps.people() };
    if (area === "analytics") {
      if (target === "settings" && method === "GET") return platform.analyticsSettings.get();
      if (target === "settings" && method === "PUT") return platform.analyticsSettings.save(await body(), actor);
      if (target === "history" && method === "GET") return { queries: platform.analytics.history() };
      if (target === "alias-suggestions" && !action && method === "GET") return { suggestions: platform.valueIndex.suggestions(), index: platform.valueIndex.status() };
      if (target === "alias-suggestions" && (action === "approve" || action === "dismiss") && method === "POST") {
        return platform.valueIndex.decideSuggestion(suggestionInput.parse(await body()), action === "approve", actor);
      }
    }
    if (area === "runs") {
      if (!target && method === "GET") return { runs: platform.engine.list({ limit: 100 }).map((run) => runAsSeen(run, actor)) };
      if (target && !action && method === "GET") {
        const run = platform.engine.view(target);
        if (!run) throw new PlatformError(404, "No such run.");
        const seen = runAsSeen(run, actor);
        return { run: seen, checkpoints: seen === run ? platform.engine.checkpoints(target) : [] };
      }
      if (target && action === "cancel" && method === "POST") {
        platform.engine.cancel(actor, target);
        const run = platform.engine.view(target);
        return { run: run && runAsSeen(run, actor) };
      }
    }
    if (area === "actions" && !target && method === "GET") return { actions: platform.actions.list().map((item) => actionAsSeen(item, actor)) };
    throw new PlatformError(404, "No such agent platform route.");
  }

  /** An answer as its reader may see it: an administrator sees how it was made; a reader sees the result, where it came
   * from, and what it waits for or lacks, never the statement or which model planned it. */
  function present(answer: AnalyticsAnswer, isAdmin: boolean): AnalyticsAnswer {
    if (isAdmin) return answer;
    const source = answer.provenance && platform.sql.approvedMappingSet(answer.provenance.mappingSetId);
    if (answer.status === "refused") {
      return { status: "refused", ...(answer.outcome ? { outcome: answer.outcome } : {}), ...(answer.runId ? { runId: answer.runId } : {}),
        text: "The data source could not answer this question. Try again or ask your workspace administrator." } satisfies AnalyticsAnswer;
    }
    const { status, outcome, runId, clarificationId, caveats, text, value, numerator, denominator, columns, rows, clarify, provenance } = answer;
    return { status, ...(outcome ? { outcome } : {}), ...(runId ? { runId } : {}), ...(clarificationId ? { clarificationId } : {}), ...(caveats ? { caveats } : {}),
      text, value, numerator, denominator, columns, rows, clarify, sourceName: source?.name, sourceRange: provenance?.timeRange } satisfies AnalyticsAnswer;
  }

  async function member(path: string, method: string, url: URL, body: () => Promise<unknown>, actor: Principal, isAdmin: boolean, auth: RequestAuth): Promise<unknown | typeof PASS> {
    const parts = path.slice(PREFIX.length).split("/");
    if (parts[0] === "me") {
      if (path === PREFIX + "me/sql-agents" && method === "GET") {
        const agents: SqlAgentSummary[] = deps.bots().flatMap(({ id, name, description, hidden }) => {
          // V2: any published bot this person may query SQL through is a SQL agent, a hybrid bot included (V1 listed
          // `botType: "analytics"` only, so a hybrid bot with live SQL never showed).
          if (hidden || !platform.registry.published(id)) return [];
          return platform.authorizer.grantsFor(actor, id)?.sql ? [{ id, name, description }] : [];
        });
        return { agents };
      }
      if (parts[1] === "memory" && !parts[2] && method === "GET") return { records: platform.memory.mine(actor) };
      if (parts[1] === "memory" && parts[2] && method === "DELETE") {
        const allowed = { type: "long_term" as const, read: true, write: true, scopes: ["user" as const], collections: [], retentionDays: null };
        const deleted = platform.memory.delete({ principal: actor, botId: "", policy: allowed }, parts[2]);
        if (!deleted) throw new PlatformError(404, "No memory of yours has that id.");
        return { ok: true };
      }
      if (parts[1] === "actions" && method === "GET") return { actions: platform.actions.list({ requestedBy: actor.email ?? actor.id }) };
      if (parts[1] === "runs" && method === "GET") return { runs: platform.engine.list({ requestedBy: actor.email ?? actor.id, limit: 50 }) };
      if (parts[1] === "follow-ups" && method === "GET") {
        const followUps = platform.actions.followUps(actor);
        return { followUps: ownOnly() ? followUps.filter(({ created_for }) => created_for === principalLabel(actor)) : followUps };
      }
      if (parts[1] === "access" && parts[2] && id.test(parts[2]) && method === "GET") return platform.authorizer.simulate(actor, parts[2]);
    }
    if (parts[0] === "analytics" && parts[1] === "ask" && method === "POST") {
      const input = askInput.parse(await body());
      const refusedByDepartment = deps.dataRefusal?.(auth, input.botId);
      if (refusedByDepartment) throw new DataDepartmentRefusal(refusedByDepartment);
      const grants = platform.authorizer.grantsFor(actor, input.botId);
      if (!grants?.sql) {
        platform.audit.record({ actor, action: "analytics.ask", targetKind: "bot", targetId: input.botId, outcome: "denied", detail: { reason: "no sql grant" } });
        throw new PlatformError(403, "This bot may not answer data questions for you.");
      }
      const answer = await platform.analytics.ask({ principal: actor, botId: input.botId, grants, question: input.question, conversationKey: `ui:${input.conversationId}` });
      const current = platform.authorizer.grantsFor(actor, input.botId);
      const source = answer.provenance && platform.sql.approvedMappingSet(answer.provenance.mappingSetId);
      if ((auth.kind === "session" && deps.sessionLive?.(auth.session.id) === false) ||
        current?.version !== grants.version || JSON.stringify(current.sql) !== JSON.stringify(grants.sql) ||
        (answer.provenance && source?.version !== answer.provenance.semanticVersion)) {
        throw new PlatformError(403, "Data access changed while this question was running.");
      }
      return present(answer, isAdmin);
    }
    // The governed semantic layer: its own rights (explain, approve, manage) are checked per call, whatever the session's scope.
    if (parts[0] === "semantic") {
      // A resumed question runs on its bot again: the department rule first (R5).
      const grantsFor = (botId: string) => {
        const refused = deps.dataRefusal?.(auth, botId);
        if (refused) throw new DataDepartmentRefusal(refused);
        return platform.authorizer.grantsFor(actor, botId);
      };
      const answered = await semanticRoute({ platform, parts: parts.slice(1), method, url, body, actor, grantsFor, present: (answer) => present(answer, isAdmin) });
      if (answered !== undefined) return ownOnly() ? withoutAskedQuestions(answered) : answered;
    }
    if (parts[0] === "actions" && parts[1] && (parts[2] === "approve" || parts[2] === "reject") && method === "POST") {
      // A shared clinic: an administrator may stop someone else's action, never approve it; its asker approves their own.
      if (ownOnly() && parts[2] === "approve" && platform.actions.principalOf(parts[1])?.id !== actor.id && platform.actions.get(parts[1])) {
        platform.audit.record({ actor, action: "action.decide", targetKind: "action", targetId: parts[1], outcome: "denied", detail: { reason: "not the asker" } });
        const refusal = userError("serverError.platform.notYourAction");
        throw Object.assign(new PlatformError(403, refusal.error), { errorKey: refusal.errorKey });
      }
      return { action: actionAsSeen(await platform.decideAction(parts[1], actor, parts[2] === "approve"), actor) };
    }
    if (parts[0] === "audit" && method === "GET" && isAdmin) {
      const before = Number(url.searchParams.get("before")) || undefined;
      const limit = Number(url.searchParams.get("limit")) || undefined;
      return { events: platform.audit.list({
        ...(url.searchParams.get("targetKind") ? { targetKind: url.searchParams.get("targetKind")! } : {}),
        ...(url.searchParams.get("targetId") ? { targetId: url.searchParams.get("targetId")! } : {}),
        ...(before ? { before } : {}), ...(limit ? { limit } : {}),
      }) };
    }
    return PASS;
  }

  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    if (!path.startsWith(PREFIX)) return PASS;
    res.setHeader("Cache-Control", "private, no-store");
    const actor = deps.principalOf(auth);
    const isAdmin = isPlatformAdmin(auth, actor);
    const body = () => readBody(req) as Promise<unknown>;
    try {
      const answered = await member(path, method, url, body, actor, isAdmin, auth);
      if (answered !== PASS) return json(res, 200, answered);
      if (!isAdmin) {
        platform.audit.record({ actor, action: "api.refused", targetKind: "route", targetId: scrubHeldSecrets(`${method} ${path}`).slice(0, 200), outcome: "denied" });
        return json(res, 403, { error: "Only a workspace administrator can manage bots and their capabilities." });
      }
      return json(res, 200, await admin(path, method, body, actor, auth));
    } catch (error) {
      if (error instanceof DataDepartmentRefusal) {
        return json(res, 409, { ...userError("serverError.data.department", error.refusal), code: "data_department" });
      }
      if (error instanceof PlatformError) return json(res, error.status, { error: error.message, ...userErrorFields(error), ...(error.issues ? { issues: error.issues } : {}) });
      if (error instanceof z.ZodError) return json(res, 400, { error: "The request body is not in the expected shape.", issues: error.issues.slice(0, 10).map(({ path: at, message }) => ({ path: at.join("."), message })) });
      if (error && typeof error === "object" && "status" in error && typeof error.status === "number") return json(res, error.status, { error: error instanceof Error ? error.message : "Request failed." });
      console.error(JSON.stringify({ event: "agent_platform_route_error", path, method, error: error instanceof Error ? error.message.slice(0, 200) : "unknown" }));
      return json(res, 500, { error: "The agent platform could not complete this request." });
    }
  };
}
