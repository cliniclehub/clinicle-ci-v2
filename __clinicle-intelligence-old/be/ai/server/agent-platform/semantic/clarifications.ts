// Questions the system needs a person to answer, and the answers as they were given. An answer is evidence: it is kept
// word for word, apart from the definitions proposed from it, and it approves nothing. One question exists once however
// often it comes up; the same answer twice is one answer; a second, different answer before anything is approved is a
// conflict for a reviewer, never a silent replacement.
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";

import {
  AMBIGUITY_TYPES, type AmbiguityType, type AnswerInput, type ClarificationAnswer, type ClarificationOption, type ClarificationRequest, type ClarificationStatus,
  type EvidenceRef, type SemanticDefinition,
} from "../../../shared/semantic.ts";
import { scrubHeldSecrets } from "../../../shared/redact.ts";
import { scrubTypedTogether } from "../held-spellings.ts";
import type { Audit } from "../audit.ts";
import type { PlatformDb } from "../db.ts";
import { PlatformError, principalLabel, type Principal } from "../principal.ts";
import { metricFilterSchema, transitionRuleSchema } from "../schemas.ts";
import type { Interpretation, InterpretContext, Interpreter } from "./interpret.ts";
import type { SemanticRegistry } from "./registry.ts";
import type { SemanticRoleStore } from "./roles.ts";

interface RequestRow {
  id: string; dedupe_key: string; subject: string; concept_key: string | null; ambiguity_type: AmbiguityType; question: string; why: string; options_json: string;
  context_json: string; status: ClarificationStatus; run_id: string | null; assigned_to: string | null; times_asked: number; definition_ids_json: string;
  created_by: string; created_at: number; updated_at: number; expires_at: number | null;
}
interface AnswerRow {
  id: string; request_id: string; kind: ClarificationAnswer["kind"]; answer_text: string; input_json: string; content_hash: string; idempotency_key: string; actor: string;
  actor_role: string; extracted_json: string; validation_json: string; status: ClarificationAnswer["status"]; created_at: number;
}

const ACTIVE: readonly ClarificationStatus[] = ["open", "answered", "pending_approval", "conflict"];
/** How long "I don't know" or "skip for now" keeps a question from being asked again. */
export const SKIP_DAYS = 30;
/** An open question nobody answers is closed after this long; it is asked again if it still matters. */
export const OPEN_DAYS = 90;

const name = z.string().trim().min(1).max(256);
const answerSchema = z.object({
  kind: z.enum(["definition", "option", "unknown", "ask_owner", "skip"]),
  text: z.string().trim().max(4000).optional(),
  optionId: z.string().max(256).optional(),
  values: z.record(z.string().max(200), z.string().max(200)).optional(),
  metric: z.object({
    id: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/u).optional(), name: z.string().trim().min(1).max(100).optional(), object: name.optional(),
    aggregation: z.enum(["count", "count_distinct", "sum", "avg", "min", "max", "ratio", "transition_count"]).optional(), column: name.optional(),
    filters: z.array(metricFilterSchema).max(10).optional(), numerator: z.string().max(64).optional(), denominator: z.string().max(64).optional(),
    synonyms: z.array(z.string().trim().min(1).max(100)).max(30).optional(), transition: transitionRuleSchema.optional(),
    unit: z.string().trim().max(40).optional(), nullHandling: z.enum(["ignore", "zero"]).optional(),
  }).strict().optional(),
  object: name.optional(),
  concept: z.object({ name: z.string().trim().min(1).max(100).optional(), description: z.string().trim().max(1000).optional(), synonyms: z.array(z.string().trim().min(1).max(100)).max(30).optional() }).strict().optional(),
  missingSource: z.string().trim().min(1).max(500).optional(),
  time: z.object({ column: name, storedAs: z.enum(["utc", "local"]), timezone: z.string().min(1).max(64) }).strict().optional(),
  idempotencyKey: z.string().regex(/^[\w.:-]{1,120}$/u).optional(),
}).strict();

export interface OpenInput {
  subject: string;
  conceptKey?: string | null;
  ambiguityType: AmbiguityType;
  question: string;
  why: string;
  options?: ClarificationOption[];
  context?: ClarificationRequest["context"];
  runId?: string | null;
  /** A question a person asked that led here, kept (at most five) so the answerer sees how the word is used. */
  askedQuestion?: string;
}

export type Clarifications = ReturnType<typeof createClarifications>;

export function createClarifications(deps: {
  platform: PlatformDb; audit: Audit; roles: SemanticRoleStore; registry: SemanticRegistry; interpreter: Interpreter;
  /** What an answer may be about: the connection's views, their profiles and the target catalog. */
  context: (request: ClarificationRequest, actor: Principal) => InterpretContext | null;
  /** Checks a transition rule against the data before it is proposed; returns what stands in its way, if anything. */
  checkTransition?: (connectorId: string, object: string, rule: NonNullable<Interpretation["transition"]>["rule"], actor: Principal, said: string) => Promise<{ evidence: EvidenceRef | null; issues: string[]; followUp?: string }>;
  evidenceFor?: (connectorId: string, object: string | undefined) => EvidenceRef[];
  /** Called when a request's state changes, so a workflow waiting on it continues. */
  changed?: (request: ClarificationRequest) => void;
  now?: () => number;
}) {
  const { platform, audit, roles, registry } = deps;
  const now = deps.now ?? Date.now;
  const ws = platform.workspaceId;

  const answerView = (row: AnswerRow): ClarificationAnswer => ({
    id: row.id, requestId: row.request_id, kind: row.kind, text: row.answer_text, input: JSON.parse(row.input_json) as AnswerInput, actor: row.actor, actorRole: row.actor_role,
    extracted: JSON.parse(row.extracted_json) as ClarificationAnswer["extracted"], validation: JSON.parse(row.validation_json) as ClarificationAnswer["validation"],
    status: row.status, createdAt: row.created_at,
  });
  const answersOf = (requestId: string) => platform.all<AnswerRow>("SELECT * FROM clarification_answers WHERE workspace_id = ? AND request_id = ? ORDER BY created_at, rowid", ws, requestId).map(answerView);
  const view = (row: RequestRow): ClarificationRequest => ({
    id: row.id, subject: row.subject, conceptKey: row.concept_key, ambiguityType: row.ambiguity_type, question: row.question, why: row.why,
    options: JSON.parse(row.options_json) as ClarificationOption[], context: JSON.parse(row.context_json) as ClarificationRequest["context"], status: row.status,
    runId: row.run_id, assignedTo: row.assigned_to, timesAsked: row.times_asked, createdBy: row.created_by, createdAt: row.created_at, updatedAt: row.updated_at,
    expiresAt: row.expires_at, answers: answersOf(row.id), definitionIds: JSON.parse(row.definition_ids_json) as string[],
  });
  const rowOf = (id: string) => platform.get<RequestRow>("SELECT * FROM clarification_requests WHERE workspace_id = ? AND id = ?", ws, id);
  const keyOf = (input: Pick<OpenInput, "ambiguityType" | "subject" | "context">) => createHash("sha256")
    .update([input.ambiguityType, input.subject.trim().toLowerCase(), input.context?.connectorId ?? "", (input.context?.object ?? "").toLowerCase(), (input.context?.column ?? "").toLowerCase()].join("|")).digest("hex").slice(0, 32);
  const setStatus = (id: string, status: ClarificationStatus, extra: { expiresAt?: number | null; assignedTo?: string | null; definitionIds?: string[] } = {}) => {
    platform.run(`UPDATE clarification_requests SET status = ?, updated_at = ?${extra.expiresAt !== undefined ? ", expires_at = ?" : ""}${extra.assignedTo !== undefined ? ", assigned_to = ?" : ""}${extra.definitionIds ? ", definition_ids_json = ?" : ""}
      WHERE workspace_id = ? AND id = ?`, status, now(), ...(extra.expiresAt !== undefined ? [extra.expiresAt] : []), ...(extra.assignedTo !== undefined ? [extra.assignedTo] : []),
    ...(extra.definitionIds ? [JSON.stringify(extra.definitionIds)] : []), ws, id);
  };
  const announce = (id: string) => { const row = rowOf(id); if (row) deps.changed?.(view(row)); };

  /** A request follows the definitions proposed from its answer: all approved settles it; one rejected reopens it. */
  function follow(requestId: string) {
    const row = rowOf(requestId);
    if (!row || row.status !== "pending_approval") return;
    const ids = JSON.parse(row.definition_ids_json) as string[];
    const states = ids.map((id) => registry.get(id)?.status ?? "rejected");
    if (states.some((status) => status === "rejected" || status === "deprecated")) setStatus(requestId, "open");
    else if (states.length && states.every((status) => status === "approved" || status === "blocked" || status === "superseded")) setStatus(requestId, "resolved", { expiresAt: null });
    else return;
    announce(requestId);
  }

  /** Proposes what was read from an accepted answer, each definition with the question and the answer as its evidence. */
  function proposeFrom(request: ClarificationRequest, answerId: string, reading: Interpretation, actor: Principal, extra: EvidenceRef[]): SemanticDefinition[] {
    const said: EvidenceRef[] = [{ kind: "clarification", id: request.id, note: request.question.slice(0, 200) }, { kind: "answer", id: answerId, note: `by ${principalLabel(actor)}` }];
    return reading.drafts.map((draft) => {
      // Each definition also points at the structure and the profile of the view it is about.
      const body = draft.body as { connectorId?: string; object?: string; metric?: { object?: string } };
      const connectorId = body.connectorId ?? request.context.connectorId;
      const source = connectorId ? deps.evidenceFor?.(connectorId, body.metric?.object ?? body.object ?? request.context.object) ?? [] : [];
      return registry.propose(draft.kind, draft.body, actor, { evidence: [...said, ...(draft.kind === "concept" ? [] : source), ...(draft.kind === "metric" ? extra : [])], sourceRef: answerId, submit: true });
    });
  }

  return {
    get: (id: string) => { const row = rowOf(id); return row ? view(row) : null; },
    list(filter: { status?: ClarificationStatus | readonly ClarificationStatus[]; runId?: string; limit?: number } = {}): ClarificationRequest[] {
      const statuses = filter.status === undefined ? [] : Array.isArray(filter.status) ? filter.status as ClarificationStatus[] : [filter.status as ClarificationStatus];
      return platform.all<RequestRow>(`SELECT * FROM clarification_requests WHERE workspace_id = ?${statuses.length ? ` AND status IN (${statuses.map(() => "?").join(", ")})` : ""}${filter.runId ? " AND run_id = ?" : ""}
        ORDER BY updated_at DESC, rowid DESC LIMIT ?`, ws, ...statuses, ...(filter.runId ? [filter.runId] : []), Math.min(filter.limit ?? 200, 500)).map(view);
    },
    /** Whether this question was set aside ("not known", "skip for now") and is not due to be asked again yet. */
    setAside(input: Pick<OpenInput, "ambiguityType" | "subject" | "context">): boolean {
      return Boolean(platform.get<{ id: string }>("SELECT id FROM clarification_requests WHERE workspace_id = ? AND dedupe_key = ? AND status = 'skipped' AND expires_at > ? LIMIT 1", ws, keyOf(input), now()));
    },
    /**
     * Asks a question, once. The same question about the same thing while one is still open is that question: it is
     * returned, counted, and given the newest example of how the word was used. Asking writes no definition.
     */
    open(input: OpenInput, actor: Principal | string): { request: ClarificationRequest; created: boolean } {
      if (!AMBIGUITY_TYPES.includes(input.ambiguityType)) throw new PlatformError(400, "Unknown kind of question.");
      const dedupe = keyOf(input);
      // The subject is shown to the model and an asked question becomes an example: masked before they are cut.
      const subject = scrubHeldSecrets(input.subject).slice(0, 300);
      const askedQuestion = input.askedQuestion ? scrubHeldSecrets(input.askedQuestion).slice(0, 300) : undefined;
      const label = typeof actor === "string" ? actor : principalLabel(actor);
      const opened = platform.transaction(() => {
        const existing = platform.get<RequestRow>(`SELECT * FROM clarification_requests WHERE workspace_id = ? AND dedupe_key = ? AND status IN (${ACTIVE.map(() => "?").join(", ")})`, ws, dedupe, ...ACTIVE);
        if (existing) {
          const context = JSON.parse(existing.context_json) as ClarificationRequest["context"];
          const asked = askedQuestion ? [...new Set([...(context.askedQuestions ?? []), askedQuestion])].slice(-5) : context.askedQuestions;
          platform.run("UPDATE clarification_requests SET times_asked = times_asked + 1, context_json = ?, run_id = COALESCE(run_id, ?), updated_at = ? WHERE workspace_id = ? AND id = ?",
            JSON.stringify({ ...context, ...(asked ? { askedQuestions: asked } : {}) }), input.runId ?? null, now(), ws, existing.id);
          return { id: existing.id, created: false };
        }
        const id = `clr_${randomUUID()}`;
        platform.run(`INSERT INTO clarification_requests (id, workspace_id, dedupe_key, subject, concept_key, ambiguity_type, question, why, options_json, context_json, status, run_id, created_by, created_at, updated_at, expires_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?)`, id, ws, dedupe, subject, input.conceptKey ?? null, input.ambiguityType, input.question.slice(0, 600), input.why.slice(0, 400),
        JSON.stringify((input.options ?? []).slice(0, 12)), JSON.stringify({ ...input.context, ...(askedQuestion ? { askedQuestions: [askedQuestion] } : {}) }),
        input.runId ?? null, label, now(), now(), now() + OPEN_DAYS * 86_400_000);
        return { id, created: true };
      });
      if (opened.created) audit.record({ actor, action: "semantic.clarification.open", targetKind: "clarification", targetId: opened.id, outcome: "allowed", detail: { type: input.ambiguityType, subject: subject.slice(0, 80), run: input.runId ?? null } });
      return { request: view(rowOf(opened.id)!), created: opened.created };
    },
    /**
     * A person's answer. It is kept as given, read into definitions where it states one, and those are sent for approval;
     * nothing becomes knowledge here. The same answer again (the same key, or the same content from the same person) is
     * the answer already recorded. A different answer while an earlier one awaits approval is recorded as conflicting and
     * the question goes to review. "I don't know" and "skip" set the question aside; "ask a data owner" leaves it open.
     */
    async answer(id: string, input: unknown, actor: Principal): Promise<{ request: ClarificationRequest; answer: ClarificationAnswer; definitions: SemanticDefinition[]; duplicate: boolean }> {
      const role = roles.require(actor, "answer", { kind: "clarification", id });
      const parsed = answerSchema.safeParse(input);
      if (!parsed.success) throw new PlatformError(400, "The answer is not in the expected shape.", parsed.error.issues.slice(0, 10).map(({ path, message }) => ({ path: path.join("."), message })));
      const given = parsed.data as AnswerInput;
      const row = rowOf(id);
      if (!row) throw new PlatformError(404, "No such question.");
      const request = view(row);
      const { idempotencyKey: _key, ...content } = given;
      const hash = createHash("sha256").update(JSON.stringify(content)).digest("hex");
      const key = given.idempotencyKey ?? `${principalLabel(actor)}:${hash.slice(0, 40)}`;
      // The same key, or the same words from anyone while that answer still stands: it is that answer, not a new one.
      const earlier = platform.get<AnswerRow>("SELECT * FROM clarification_answers WHERE workspace_id = ? AND request_id = ? AND (idempotency_key = ? OR (content_hash = ? AND status = 'accepted')) ORDER BY created_at LIMIT 1",
        ws, id, key, hash);
      if (earlier) return { request, answer: answerView(earlier), definitions: request.definitionIds.flatMap((definitionId) => registry.get(definitionId) ?? []), duplicate: true };
      if (!["open", "answered", "conflict", "pending_approval"].includes(request.status)) {
        throw new PlatformError(409, `This question is already ${request.status}. To change what was decided, propose a correction to the definition.`);
      }
      const text = given.text ?? "";
      const save = (status: ClarificationAnswer["status"], extracted: ClarificationAnswer["extracted"], validation: ClarificationAnswer["validation"]) => {
        const answerId = `ans_${randomUUID()}`;
        platform.run(`INSERT INTO clarification_answers (id, workspace_id, request_id, kind, answer_text, input_json, content_hash, idempotency_key, actor, actor_role, extracted_json, validation_json, status, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, answerId, ws, id, given.kind, text, JSON.stringify(content), hash, key, principalLabel(actor), role, JSON.stringify(extracted), JSON.stringify(validation), status, now());
        return answerView(platform.get<AnswerRow>("SELECT * FROM clarification_answers WHERE workspace_id = ? AND id = ?", ws, answerId)!);
      };
      const done = (answer: ClarificationAnswer, definitions: SemanticDefinition[] = []) => {
        audit.record({ actor, action: "semantic.clarification.answer", targetKind: "clarification", targetId: id, outcome: "allowed",
          detail: { answer: answer.id, kind: given.kind, status: answer.status, validation: answer.validation.status, definitions: definitions.map((definition) => definition.id) } });
        announce(id);
        return { request: view(rowOf(id)!), answer, definitions, duplicate: false };
      };

      if (given.kind === "unknown" || given.kind === "skip") {
        const answer = save("accepted", [], { status: "valid", issues: [] });
        if (request.status === "open" || request.status === "answered") setStatus(id, "skipped", { expiresAt: now() + SKIP_DAYS * 86_400_000 });
        return done(answer);
      }
      if (given.kind === "ask_owner") {
        const answer = save("accepted", [], { status: "valid", issues: [] });
        setStatus(id, request.status, { assignedTo: (scrubHeldSecrets(text) || "a data owner").slice(0, 200) });
        return done(answer);
      }

      // An earlier answer from someone else is still waiting for a decision: this one differs, so neither is acted on
      // further until a reviewer picks. (The same person answering again is revising their own answer.)
      const standing = request.answers.filter((answer) => answer.status === "accepted" && (answer.kind === "definition" || answer.kind === "option") && answer.validation.status === "valid");
      const rival = standing.find((answer) => answer.actor !== principalLabel(actor));
      if (rival && (request.status === "pending_approval" || request.status === "conflict")) {
        const answer = save("conflicting", [], { status: "conflict", issues: [`${rival.actor} already answered this differently. A reviewer must choose which answer stands.`] });
        setStatus(id, "conflict");
        audit.record({ actor, action: "semantic.clarification.conflict", targetKind: "clarification", targetId: id, outcome: "allowed", detail: { answer: answer.id, rival: rival.id } });
        return done(answer);
      }

      const context = deps.context(request, actor);
      if (!context) throw new PlatformError(409, "This question is about a connection that can no longer be read.");
      // What an earlier, incomplete answer already said still counts: the follow-up only has to add what was missing.
      const partial = (request.context as { partial?: AnswerInput }).partial;
      // An answer that says everything by itself replaces the incomplete one before it; only one that does not is read
      // together with it. Otherwise a mistaken first attempt would be read into every later answer, and the question
      // could never be answered.
      let merged: AnswerInput = content;
      let reading = await deps.interpreter.read(request, content, context);
      if (partial && reading.status !== "valid") {
        merged = { ...partial, ...content, text: scrubTypedTogether([partial.text, text].flatMap((part) => part ? [part] : [])).slice(0, 4000), ...(partial.metric || content.metric ? { metric: { ...partial.metric, ...content.metric } } : {}) };
        reading = await deps.interpreter.read(request, merged, context);
      }
      const extra: EvidenceRef[] = [];
      if (reading.status === "valid" && reading.transition && deps.checkTransition) {
        const checked = await deps.checkTransition(context.connectorId, reading.transition.object, reading.transition.rule, actor, merged.text ?? "");
        if (checked.evidence) extra.push(checked.evidence);
        reading.issues.push(...checked.issues);
        if (checked.followUp) { reading.status = "incomplete"; reading.followUp = checked.followUp; }
      }
      const extracted = reading.drafts.map(({ kind, summary }) => ({ kind, summary: summary.slice(0, 400) }));
      if (reading.status !== "valid") {
        const answer = save("accepted", extracted, { status: reading.status, issues: reading.issues, ...(reading.followUp ? { followUp: reading.followUp } : {}) });
        if (reading.status === "incomplete") {
          platform.run("UPDATE clarification_requests SET context_json = ?, updated_at = ? WHERE workspace_id = ? AND id = ?", JSON.stringify({ ...request.context, partial: merged, followUp: reading.followUp }), now(), ws, id);
        }
        return done(answer);
      }
      let definitions: SemanticDefinition[] = [];
      let answer!: ClarificationAnswer;
      platform.transaction(() => {
        for (const mine of standing.filter((entry) => entry.actor === principalLabel(actor))) platform.run("UPDATE clarification_answers SET status = 'superseded' WHERE workspace_id = ? AND id = ?", ws, mine.id);
        answer = save("accepted", extracted, { status: "valid", issues: reading.issues });
        definitions = proposeFrom(request, answer.id, reading, actor, extra);
        const { partial: _partial, followUp: _followUp, ...context_ } = request.context as ClarificationRequest["context"] & { partial?: unknown; followUp?: unknown };
        platform.run("UPDATE clarification_requests SET context_json = ? WHERE workspace_id = ? AND id = ?", JSON.stringify(context_), ws, id);
        setStatus(id, "pending_approval", { definitionIds: definitions.map((definition) => definition.id), expiresAt: null });
      });
      follow(id);
      return done(answer, definitions);
    },
    /** A reviewer settles a conflict by choosing the answer that stands; the others are kept as they were given. */
    async resolveConflict(id: string, answerId: string, actor: Principal): Promise<ClarificationRequest> {
      roles.require(actor, "approve", { kind: "clarification", id });
      const request = rowOf(id) && view(rowOf(id)!);
      const chosen = request?.answers.find((answer) => answer.id === answerId);
      if (!request || !chosen) throw new PlatformError(404, "No such answer to this question.");
      if (request.status !== "conflict") throw new PlatformError(409, "This question has no conflict to settle.");
      const context = deps.context(request, actor);
      if (!context) throw new PlatformError(409, "This question is about a connection that can no longer be read.");
      const reading = await deps.interpreter.read(request, chosen.input, context);
      if (reading.status !== "valid") throw new PlatformError(422, `That answer cannot be acted on: ${reading.followUp ?? reading.issues.join(" ")}`);
      platform.transaction(() => {
        for (const other of request.answers.filter((answer) => answer.id !== answerId && answer.status !== "superseded")) platform.run("UPDATE clarification_answers SET status = 'superseded' WHERE workspace_id = ? AND id = ?", ws, other.id);
        platform.run("UPDATE clarification_answers SET status = 'accepted' WHERE workspace_id = ? AND id = ?", ws, answerId);
        // What the other answers proposed is withdrawn, so only the chosen reading awaits approval.
        for (const definitionId of request.definitionIds) {
          const definition = registry.get(definitionId);
          if (definition && (definition.status === "proposed" || definition.status === "pending_approval")) {
            platform.run("UPDATE semantic_definitions SET status = 'rejected', decided_by = ?, decided_at = ? WHERE workspace_id = ? AND id = ? AND version = ?", principalLabel(actor), now(), ws, definition.id, definition.version);
          }
        }
        const definitions = reading.drafts.map((draft) => registry.propose(draft.kind, draft.body, actor, {
          evidence: [{ kind: "clarification", id, note: request.question.slice(0, 200) }, { kind: "answer", id: answerId, note: `by ${chosen.actor}, chosen by ${principalLabel(actor)}` }], sourceRef: answerId, submit: true,
        }));
        setStatus(id, "pending_approval", { definitionIds: definitions.map((definition) => definition.id) });
      });
      audit.record({ actor, action: "semantic.clarification.resolve_conflict", targetKind: "clarification", targetId: id, outcome: "allowed", detail: { answer: answerId } });
      announce(id);
      return view(rowOf(id)!);
    },
    /** An approver's decision on everything proposed from a question's answer: one approval record per definition. */
    decide(id: string, approve: boolean, actor: Principal, comment = ""): { request: ClarificationRequest; definitions: SemanticDefinition[] } {
      roles.require(actor, "approve", { kind: "clarification", id });
      const row = rowOf(id);
      if (!row) throw new PlatformError(404, "No such question.");
      const ids = JSON.parse(row.definition_ids_json) as string[];
      if (row.status === "resolved" && approve) return { request: view(row), definitions: ids.flatMap((definitionId) => registry.get(definitionId) ?? []) };
      if (row.status !== "pending_approval") throw new PlatformError(409, row.status === "conflict" ? "Two answers disagree. Choose which one stands first." : "Nothing proposed from this question is waiting for a decision.");
      // Concepts first: a calculation is approved only once the word it calculates is.
      const order = ids.map((definitionId) => registry.get(definitionId)).filter((definition): definition is SemanticDefinition => Boolean(definition))
        .sort((a, b) => Number(b.kind === "concept") - Number(a.kind === "concept"));
      const definitions = platform.transaction(() => order.map((definition) =>
        definition.status === "proposed" || definition.status === "pending_approval" ? registry.decide(definition.id, definition.version, approve, actor, comment) : definition));
      follow(id);
      return { request: view(rowOf(id)!), definitions };
    },
    cancel(id: string, actor: Principal): ClarificationRequest {
      roles.require(actor, "answer", { kind: "clarification", id });
      const row = rowOf(id);
      if (!row) throw new PlatformError(404, "No such question.");
      if (ACTIVE.includes(row.status) && row.status !== "pending_approval") {
        setStatus(id, "cancelled");
        audit.record({ actor, action: "semantic.clarification.cancel", targetKind: "clarification", targetId: id, outcome: "allowed" });
        announce(id);
      }
      return view(rowOf(id)!);
    },
    /** Called when a definition changes state. */
    definitionChanged(definitionId: string) {
      for (const { id } of platform.all<{ id: string }>("SELECT id FROM clarification_requests WHERE workspace_id = ? AND status = 'pending_approval' AND definition_ids_json LIKE ?", ws, `%"${definitionId}"%`)) follow(id);
    },
    /** Closes open questions past their date and forgets that a question was set aside once its time is up. */
    sweep(): number {
      const expired = platform.all<{ id: string }>("SELECT id FROM clarification_requests WHERE workspace_id = ? AND status = 'open' AND expires_at IS NOT NULL AND expires_at < ?", ws, now());
      for (const { id } of expired) { setStatus(id, "expired"); announce(id); }
      return expired.length;
    },
    counts: () => Number(platform.get<{ n: number }>(`SELECT COUNT(*) AS n FROM clarification_requests WHERE workspace_id = ? AND status IN ('open', 'answered', 'conflict')`, ws)?.n ?? 0),
  };
}
