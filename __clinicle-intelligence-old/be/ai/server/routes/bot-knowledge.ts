import type { IncomingMessage } from "node:http";
import { z } from "zod";

import {
  KNOWLEDGE_PDF_PASSAGES_LIMIT, KNOWLEDGE_PDF_TEXT_LIMIT, KNOWLEDGE_SOURCE_CHANGED,
  type KnowledgeAnswer, type KnowledgeBaseSummary, type KnowledgeBaseView, type KnowledgeDocument, type KnowledgeReadiness, type KnowledgeSource,
} from "../../shared/knowledge-base.ts";
import {
  KNOWLEDGE_DOCUMENT_EXTENSIONS, KNOWLEDGE_DOCUMENT_LIMITS, KNOWLEDGE_DOCUMENT_SECTIONS, knowledgeDocumentKind,
  type KnowledgeDocumentKind,
} from "../../shared/knowledge-document.ts";
import type { BotAccessLevel } from "../../shared/bot-access.ts";
import { HOSTED_MASKING, InvalidKnowledgeReply, KNOWLEDGE_REPLY_TOKENS, LOCAL_MASKING, answerFromKnowledge, heldCutSince, heldCutSinceTexts, heldInRanking, heldInText, knowledgePassageTexts, newerEditions, questionParts, searchablePassages, type Masking } from "../knowledge-base/answer.ts";
import { DEFAULT_EMBEDDING_MODEL, embeddingModelStatus, heldInRankInputs, knowledgePreparation, ollamaKnowledgeRanking, prepareKnowledgeVectors, type EmbeddingModelStatus, type KnowledgeRanking } from "../knowledge-base/embeddings.ts";
import { searchableName } from "../knowledge-base/privacy.ts";
import { readDocument } from "../knowledge-base/document-read.ts";
import { KnowledgeStoreUnavailable, KnowledgeStoreVersionError, knowledgeDocumentName, knowledgeEdit, knowledgeId, knowledgePdfName, knowledgeUpload, nameKey, type KnowledgeStore } from "../knowledge-base/store.ts";
import { createVectorRemoval, fileKey } from "../knowledge-base/vector-removal.ts";
import { defaultVectorStore } from "../knowledge-base/vector-store.ts";
import { DataProtectionRefusal, type Decision } from "../data-protection/guard.ts";
import type { DataRoomDocument } from "../data-room/sync.ts";
import type { KnowledgeWriterClient } from "../python-app/knowledge-writer.ts";
import type { AppVectors } from "../python-app/vectors.ts";
import { allows, ownerOrAdmin, type RequestAuth } from "../request-auth.ts";
import type { SideJobText } from "../side-jobs.ts";
import type { AnswerOutcome, KnowledgeBaseChat, AskDocuments, AskReply, AskFailure, AnswerSession, AskRequest, KnowledgeRights, KnowledgeOverviewBot, KnowledgeStoreWant, KnowledgeStoreRead, KnowledgeAnswering, KnowledgeReadSources, KnowledgeWriteRead, KnowledgeWriteSources, StoredDocuments } from "./bot-knowledge-types.ts";
import { HELD_CHECK_MS, createKnowledgeAskBridge, untilAborted, type KnowledgeAskSources } from "./knowledge-ask-bridge.ts";
import { KIND_NAMES, KNOWN_EXTENSIONS, TOO_MUCH_TEXT, acceptedType, codeFor, documentPassages, looksLike, noText, originalHeaders, passagesOver, refusedRead } from "../knowledge-base/document-upload.ts";
import { PASS, type RouteContext, type RouteHandler } from "./table.ts";

export const KNOWLEDGE_ROUTE = /^\/api\/bots\/([\w-]{1,128})\/knowledge(?:\/(ask|damaged|enabled|pdf|document|[a-f\d]{64})(\/original)?)?$/;
const STORE_NEWER = { code: "knowledge_store_newer", error: "This Knowledge Base was saved by a newer version of the app. Update the app to use it; nothing was changed." };
export const MODEL_NOT_ALLOWED = { code: "knowledge_model_not_allowed", error: "This installation’s data-protection settings don’t allow Knowledge Base content to be sent to this agent’s model. Use a model that runs on this computer, or ask the person responsible for data protection." };
const MODEL_FAILED = { error: "The model could not answer right now. Try again or check the agent’s model settings." };
const NOT_PROTECTED = { code: "knowledge_not_protected", error: "This question was not sent because identifiers could not be removed from it. Rephrase the question without personal details." };
/** How long Ask may take in all, model and embedding calls included. */
export const ASK_TIMEOUT_MS = 120_000;
/** Ask's time limit for this server: ASK_TIMEOUT_MS, except in a sealed test run (OMB_TEST_SEALED_PATH=1), where
 * OMB_TEST_KNOWLEDGE_ASK_TIMEOUT_MS may shorten it to between 1 and 120 seconds so a model that hangs can be tested. */
export function knowledgeAskTimeoutMs(env: NodeJS.ProcessEnv): number {
  const asked = env.OMB_TEST_KNOWLEDGE_ASK_TIMEOUT_MS;
  if (env.OMB_TEST_SEALED_PATH !== "1" || !asked || !/^\d{1,9}$/u.test(asked)) return ASK_TIMEOUT_MS;
  return Math.min(ASK_TIMEOUT_MS, Math.max(1_000, Number(asked)));
}
const NO_SUCH_AGENT = { error: "No such agent." };
const ASK_REFUSED = { error: "You cannot ask this agent’s Knowledge Base." };
const SCOPE_CHANGED = { code: "knowledge_scope_changed", error: "The source files changed while answering. Check the current files and ask again." };
/** The files being answered from changed, or the asker lost access, before a model or embedding call: nothing more is sent. */
class KnowledgeScopeChanged extends Error {}
export const SWITCHED_OFF = { code: "knowledge_off", error: "This agent’s Knowledge Base is switched off. Its files are kept; an admin or the department's manager can switch it on again." };
/** Someone switched the Knowledge Base off while an answer was running: nothing more is sent. */
class KnowledgeSwitchedOff extends Error {}
const STORE_UNAVAILABLE = { code: "knowledge_store_unavailable", error: "The Knowledge Base files could not be read or saved on this computer. Nothing was changed; check the app's data folder and try again." };
const SOURCE_CHANGED = { code: KNOWLEDGE_SOURCE_CHANGED, error: "This file changed after the answer was given. Ask again to see the current version." };
const SOURCE_GONE = { error: "This source is no longer available." };
const MIB = 1024 * 1024;
/** Originals being fetched or read at once in this process: each holds a whole PDF (up to 50 MB from Drive) in memory. */
const ORIGINALS_MAX = 4;
/** Documents being read at once, each in a process of its own (knowledge-base/document-read.ts). */
const DOCUMENT_READS_MAX = 2;
/** How often the vectors of removed files are looked for and deleted. */
const VECTOR_SWEEP_MS = 60_000;

/** A request body's bytes, or null past `limit` (read to the end either way, so the answer still reaches the sender). */
function rawBody(req: IncomingMessage, limit: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    req.on("data", (chunk: Buffer) => { bytes += chunk.length; if (bytes <= limit) chunks.push(chunk); });
    req.on("end", () => resolve(bytes > limit ? null : Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/** Why an original was not sent, as a category only: never a file name or its text. */
function sourceIssue(outcome: string) {
  console.warn(`knowledge: source original not sent (${outcome})`);
}

export const uploadInput = knowledgeUpload.extend({ replaces: knowledgeId.optional() });
const askInput = z.object({
  question: z.string().trim().min(1).max(2000),
  scope: z.object({
    mode: z.enum(["only", "except"]),
    documentIds: z.array(knowledgeId).min(1).max(32),
  }).strict().optional(),
}).strict();

export type { AnswerOutcome, KnowledgeBaseChat, AskDocuments, AskReply, AskFailure, AnswerSession, AskRequest, KnowledgeRights, KnowledgeFacts, KnowledgeOverviewBot, KnowledgeStoreWant, KnowledgeStoreRead, KnowledgeStoreAnswer, KnowledgeAnswering, KnowledgeReadSources, KnowledgeWriteRead, KnowledgeWriteSources } from "./bot-knowledge-types.ts";

export type BotKnowledgeDeps = Parameters<typeof createBotKnowledge>[0];

/** A Knowledge Base write as the TypeScript route tells it apart (python-app/groups.ts knowledgeWriteTarget): the ones
 * the Python app may answer after writePrelude, that is every write but a document's upload. */
type PreludedWrite = "enabled" | "upload" | "edit" | "remove" | "damaged";
function preludedWrite(method: string, target: string | undefined): PreludedWrite | null {
  if (target === "enabled") return method === "PUT" ? "enabled" : null;
  if (target === "damaged") return method === "DELETE" ? "damaged" : null;
  if (target === undefined) return method === "POST" ? "upload" : null;
  if (!knowledgeId.safeParse(target).success) return null;
  return method === "PATCH" ? "edit" : method === "DELETE" ? "remove" : null;
}
/** Why a document's text cannot be edited: it was read from its pages or sections. */
export function notTextError(kind: KnowledgeDocumentKind | undefined): string {
  return kind === undefined || kind === "pdf" ? "A PDF can be renamed or replaced, not edited as text." : "This file can be renamed or replaced, not edited as text.";
}
export const CANNOT_EDIT = { error: "You cannot edit this agent’s Knowledge Base." };
const CANNOT_SWITCH = { error: "Only an admin or the manager of this agent’s department can switch its Knowledge Base on or off." };

/** A store error as the routes answer it, logged as they log it; null for any other error. */
function storeRefusal(error: unknown): "newer" | "unavailable" | null {
  if (error instanceof KnowledgeStoreVersionError) return "newer";
  if (error instanceof KnowledgeStoreUnavailable) {
    console.warn("knowledge: store unavailable", (error.cause as NodeJS.ErrnoException | undefined)?.code ?? "unknown");
    return "unavailable";
  }
  return null;
}

export function createBotKnowledge(deps: {
  knowledge: KnowledgeStore;
  /** The writer RPC (python-app/knowledge-writer.ts): while the Python app writes the store, a document's upload hands
   * it the document it read. */
  writes?: Pick<KnowledgeWriterClient, "addDocument">;
  exists(botId: string): boolean;
  levelOf(auth: RequestAuth, botId: string): BotAccessLevel;
  sharedWorkspace: boolean;
  /** Who may switch an agent's Knowledge Base on or off: the owner and admins by default. */
  canSwitch?(auth: RequestAuth, botId: string): boolean;
  /** Someone who looks after the agent's Knowledge Base whatever their level on the agent (a manager of its team). */
  managesKnowledge?(auth: RequestAuth, botId: string): boolean;
  /** The agents, for the Knowledge Bases overview (GET /api/knowledge-bases). */
  bots?(): ReadonlyArray<{ id: string; name: string; section?: string; hidden?: boolean; defaultBot?: { person?: string } }>;
  writer(botId: string): SideJobText | null;
  embeddingUrl?(botId: string): string | undefined;
  embeddingModel?: string;
  /** Ollama's keep_alive for the embedding model: the agent's Ollama server's "keep the model loaded" setting. */
  embeddingKeepAlive?(botId: string): number | string | undefined;
  /** Whether the Ollama at an /api/embed address has the embedding model (knowledge-base/embeddings.ts by default). */
  embeddingStatus?(url: string, model: string): Promise<EmbeddingModelStatus>;
  /** Embeds a Knowledge Base's passages in the background (knowledge-base/embeddings.ts by default). */
  prepareVectors?: typeof prepareKnowledgeVectors;
  /** Where the ids of stored vectors are written down, so a removed file's are deleted (knowledge-base/
   * vector-removal.ts); without it none is. */
  vectorLedger?: string;
  /** Whether the vector database (Milvus) answers; absent in tests that have none. */
  vectorStoreReady?: () => Promise<boolean>;
  /** Slice 4d2 (OMB_PYTHON_VECTORS): what the Python app embeds and ranks itself (python-app/vectors.ts). */
  appVectors?: AppVectors;
  /** How long a model call that ignored its abort may keep the agent's Knowledge Base busy. */
  drainLimitMs?: number;
  /** Ask's time limit (ASK_TIMEOUT_MS by default; knowledgeAskTimeoutMs). */
  askTimeoutMs?: number;
  /** The Data Room's files as documents for Ask, when the agent has been given it and it is set up; else []. */
  dataRoomDocuments?(botId: string): DataRoomDocument[];
  /** A Data Room PDF's original, downloaded now (DataRoomSync.original) while the agent holds the Data Room; else null. */
  dataRoomOriginal?(botId: string, documentId: string, signal: AbortSignal): Promise<Uint8Array | "changed" | null>;
  /** The Data Room's files for the Knowledge Base view, null unless the agent has been given it. */
  dataRoomView?(botId: string): { documents: KnowledgeDocument[]; syncedAt: number | null } | null;
  /** A clinic server several people sign in to: names and contact details are masked even for a model on this computer. */
  alwaysDeidentify?(): boolean;
  protection?: {
    decide(botId: string): Decision | null;
    authorize(botId: string): Decision | null;
    enforced(): boolean;
    guard(botId: string, generate: (prompt: string) => Promise<string>): (prompt: string) => Promise<string>;
  };
}): {
  routes: RouteHandler; chat: KnowledgeBaseChat; host: KnowledgeReadSources;
  prepareDataRoomVectors(botId: string): void;
  /** One sweep of removed files' vectors now (one runs every VECTOR_SWEEP_MS by itself); nothing without a ledger. */
  sweepVectors(): Promise<void>;
  /** Ask answered by the Python app, on this server's session (knowledge-ask-bridge.ts). */
  ask: KnowledgeAskSources;
  /** Ask's steps before its body is read, for the Python app's forward: true when the request may go on. */
  askPrelude(ctx: RouteContext): Promise<boolean>;
  /** The writes' steps before their body is read, for the Python app's forward: true when it may go on. */
  writePrelude(ctx: RouteContext): Promise<boolean>;
  /** What the Python app asks while it writes the store. */
  write: KnowledgeWriteSources;
} {
  /** What `auth` may do with one agent's Knowledge Base. */
  function rightsFor(auth: RequestAuth, botId: string) {
    const level = () => deps.exists(botId) ? deps.levelOf(auth, botId) : "none";
    const manages = () => deps.exists(botId) && deps.managesKnowledge?.(auth, botId) === true;
    const edit = () => (level() === "edit" && (deps.sharedWorkspace || allows(auth, "knowledge.edit", undefined, () => ownerOrAdmin(auth)))) || manages();
    const ask = () => ((deps.sharedWorkspace || allows(auth, "knowledge.use", undefined, () => ownerOrAdmin(auth))) && ["chat", "edit"].includes(level())) || manages();
    const canSwitch = () => deps.exists(botId) && ((deps.canSwitch ? deps.canSwitch(auth, botId) : allows(auth, "knowledge.edit", undefined, () => ownerOrAdmin(auth))) || manages());
    return { edit, ask, canSwitch };
  }
  /** The rights the view shows, read now, and with `dataRoom` the Data Room's files for someone who may ask or edit. */
  function rightsNow(auth: RequestAuth, botId: string, dataRoom: boolean): KnowledgeRights {
    const { edit, ask, canSwitch } = rightsFor(auth, botId);
    const canEdit = edit(), canAsk = ask();
    const room = dataRoom && (canAsk || canEdit) ? deps.dataRoomView?.(botId) : null;
    return { canEdit, canAsk, canSwitch: canSwitch(), ...(room ? { dataRoom: room } : {}) };
  }
  function storeRead(botId: string, want: KnowledgeStoreWant): KnowledgeStoreRead {
    const documents = want.list ? deps.knowledge.list(botId) : undefined;
    const damaged = want.damaged ? deps.knowledge.damaged(botId) : undefined;
    const enabled = want.enabled ? deps.knowledge.enabled(botId) : undefined;
    return {
      ...(documents ? { documents } : {}),
      ...(want.damaged ? { damaged: damaged ? { copies: damaged.copies, latestAt: new Date(damaged.latestAt).toISOString() } : null } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
    };
  }
  /** The view's file list: each file's passages counted, the newer edition that replaces it, and whether its text can
   * be edited (for someone who may edit). */
  function documentRows(stored: StoredDocuments, editing: boolean): KnowledgeDocument[] {
    const replaced = newerEditions(stored);
    return stored.map(({ id, name, passages, text, kind }) => ({ id, name, passages: passages.length,
      ...(replaced.has(id) ? { supersededBy: replaced.get(id)! } : {}), ...(kind ? { kind } : {}), ...(editing && text !== undefined ? { editable: true as const } : {}) }));
  }
  async function readinessFor(botId: string, decision: Decision | null | undefined): Promise<KnowledgeReadiness> {
    const model = deps.embeddingModel ?? DEFAULT_EMBEDDING_MODEL;
    const answers: KnowledgeReadiness["answers"] = deps.protection && !decision?.allowed ? { ready: false, reason: "model-not-allowed" }
      : deps.writer(botId) ? { ready: true } : { ready: false, reason: "no-model" };
    const url = deps.embeddingUrl?.(botId);
    if (!url) return { answers, meaning: { ready: false, model, reason: "not-local-ollama" } };
    const status = await (deps.embeddingStatus ?? ((address, wanted) => embeddingModelStatus(address, wanted)))(url, model);
    if (status === "ready" && deps.vectorStoreReady && !(await deps.vectorStoreReady())) return { answers, meaning: { ready: false, model, reason: "unreachable" } };
    return { answers, meaning: status === "ready" ? { ready: true, model } : { ready: false, model, reason: status } };
  }
  /** Where questions go and whether the policy allows it, and whether Ask can answer now. */
  async function modelAndReadiness(botId: string): Promise<KnowledgeAnswering> {
    const decision = deps.protection?.decide(botId);
    return {
      ...(decision && deps.protection ? { model: { destination: decision.destination.kind, engine: decision.destination.engine, allowed: decision.allowed, enforced: deps.protection.enforced() } } : {}),
      readiness: await readinessFor(botId, decision),
    };
  }
  /** The Knowledge Base view: rights, files, Data Room, damaged copies (for editors), the switch, model and readiness. */
  async function viewOf(auth: RequestAuth, botId: string): Promise<KnowledgeBaseView> {
    const { canEdit, canAsk, canSwitch, dataRoom } = rightsNow(auth, botId, true);
    const read = storeRead(botId, { list: canAsk || canEdit, damaged: canEdit, enabled: true });
    const enabled = read.enabled!;
    return {
      canEdit,
      canAsk,
      enabled,
      canSwitch,
      documents: documentRows(read.documents ?? [], canEdit),
      ...(dataRoom ? { dataRoom } : {}),
      ...(read.damaged ? { damaged: read.damaged } : {}),
      ...(canAsk && enabled ? await modelAndReadiness(botId) : {}),
    };
  }
  /** The agent's own files plus the Data Room's, for Ask and for the vectors. */
  const searchable = (botId: string) => [...deps.knowledge.list(botId), ...(deps.dataRoomDocuments?.(botId) ?? [])];
  /** What each source shows, from stored data and never from the model: the passage as Ask read it (masked the same
   * way), a Drive file's link, and the page and revision when its original can be opened, with the original's kind
   * and the section's label when it has them. */
  const decorate = (answer: KnowledgeAnswer, scoped: ReturnType<typeof searchable>, masking: Masking): KnowledgeAnswer => {
    const mark = (source: KnowledgeSource): KnowledgeSource => {
      const document = scoped.find(({ id }) => id === source.id);
      if (!document) return source;
      const context = searchablePassages([document], masking).find(({ passage }) => passage === source.passage)?.quote;
      const page = document.pages?.[source.passage - 1];
      const kind = "kind" in document ? document.kind : undefined;
      const label = page !== undefined && "labels" in document ? document.labels?.[page - 1] : undefined;
      return {
        ...source,
        ...("origin" in document ? { link: document.link, origin: document.origin, ...(document.location ? { location: searchableName(document.location, masking.hosted) } : {}) } : {}),
        ...(context ? { context } : {}),
        ...(page !== undefined && document.revision ? { page, revision: document.revision, ...(kind ? { kind } : {}), ...(label ? { label: searchableName(label, masking.hosted) } : {}) } : {}),
      };
    };
    return { ...answer, parts: answer.parts.map((part) => ({ ...part, source: part.source && mark(part.source), ...(part.conflict ? { conflict: mark(part.conflict) } : {}) })) };
  };
  let originals = 0;
  let documentReads = 0;
  const answering = new Set<string>();
  const preparing = new Set<string>();
  const removal = deps.vectorLedger ? createVectorRemoval({
    file: deps.vectorLedger,
    agents: () => (deps.bots?.() ?? []).map(({ id }) => id),
    // A damaged file is left to whoever reads it next: nothing of its agent's is removed meanwhile.
    files: (botId) => deps.knowledge.state(botId) === "damaged" ? null : searchable(botId),
    stamp: (botId) => {
      const own = deps.knowledge.stamp(botId);
      return own === null ? null : JSON.stringify([own, (deps.dataRoomDocuments?.(botId) ?? []).map(fileKey)]);
    },
    busy: (botId) => preparing.has(botId) || answering.has(botId) || draining.has(botId),
    remove: async (ids) => defaultVectorStore().remove?.(ids),
  }) : undefined;
  if (removal) {
    // The files there are now, whose vectors may be stored already: read before anything can remove one.
    removal.noteAll();
    setImmediate(() => void removal.sweep());
    setInterval(() => void removal.sweep(), VECTOR_SWEEP_MS).unref();
  }
  /** Embeds the agent's passages in the background, on its own Ollama on this computer only, so every question can be
   * ranked by meaning against the whole Knowledge Base. One run per agent at a time; passages already done are skipped. */
  function prepareVectors(botId: string, dataRoomOnly = false) {
    const url = deps.embeddingUrl?.(botId);
    if (!url || preparing.has(botId)) return;
    let documents: AskDocuments;
    let masking: Masking;
    let texts: string[];
    let heldCut: () => ReadonlySet<string>;
    try {
      if (dataRoomOnly && !mayPrepareDataRoom()) return;
      documents = dataRoomOnly ? deps.dataRoomDocuments?.(botId) ?? [] : searchable(botId);
      const deidentify = deps.alwaysDeidentify?.() === true || deps.protection?.decide(botId)?.destination.kind !== "local";
      masking = deidentify ? HOSTED_MASKING : LOCAL_MASKING;
      texts = knowledgePassageTexts(documents, deidentify);
      heldCut = heldCutSinceTexts(documents, masking);
      if (dataRoomOnly) {
        const snapshot = new Set(documents.map(fileKey));
        const cut = heldCut;
        heldCut = () => {
          const available = deps.dataRoomDocuments?.(botId) ?? [];
          if (!mayPrepareDataRoom() || available.length !== snapshot.size || available.some((file) => !snapshot.has(fileKey(file)))) {
            throw new KnowledgeScopeChanged();
          }
          return cut();
        };
      }
    } catch {
      return;
    }
    if (!texts.length) return;
    removal?.note(botId, documents, masking);
    preparing.add(botId);
    const options = { model: deps.embeddingModel, keepAlive: deps.embeddingKeepAlive?.(botId), heldCut };
    void (preparedByApp(url, documents, masking, texts, options) ?? (deps.prepareVectors ?? prepareKnowledgeVectors)(url, texts, options))
      .catch(() => 0)
      .finally(() => {
        // Noted again: a value held while they were embedded changed what some are stored under.
        removal?.note(botId, documents, masking);
        preparing.delete(botId);
      });

    function mayPrepareDataRoom() {
      const decision = deps.protection?.decide(botId);
      return decision?.allowed === true && decision.destination.kind === "local"
        && deps.knowledge.enabled(botId) && deps.embeddingUrl?.(botId) === url;
    }
  }
  /** Set once the Ask bridge distrusts the Python app: it is given nothing more to prepare either. */
  let appDistrusted = false;
  /** The preparation run by the Python app (Slice 4d2), or null to run it here: with the app not preparing, not ready or
   * distrusted, or when it could rebuild a held secret from these files, checked as the Ask bridge's begin checks a
   * library it then answers here (heldInRanking, for at most HELD_CHECK_MS). */
  function preparedByApp(url: string, documents: AskDocuments, masking: Masking, texts: string[], { model = DEFAULT_EMBEDDING_MODEL, keepAlive, heldCut }: { model?: string; keepAlive?: number | string; heldCut: () => ReadonlySet<string> }): Promise<void> | null {
    const app = deps.appVectors?.prepare;
    if (!app || appDistrusted) return null;
    try {
      const started = performance.now();
      if (heldInRanking("", documents, masking, { until: () => performance.now() - started > HELD_CHECK_MS })) return null;
      return app({ url, model, ...(keepAlive !== undefined ? { keepAlive } : {}), preparation: knowledgePreparation(texts, model, heldCut, heldInText), stopped: () => appDistrusted });
    } catch {
      return null;
    }
  }
  const draining = new Set<string>();
  const drainLimitMs = deps.drainLimitMs ?? 120_000;
  function releaseWhenSettled(botId: string, work: Promise<unknown> | undefined) {
    if (!work) {
      answering.delete(botId);
      return;
    }
    let released = false;
    draining.add(botId);
    const release = () => {
      if (released) return;
      released = true;
      clearTimeout(limit);
      draining.delete(botId);
      answering.delete(botId);
    };
    const limit = setTimeout(() => {
      console.warn("knowledge: a model call outlived its cancellation; accepting new questions for this agent again");
      release();
    }, drainLimitMs);
    limit.unref?.();
    work.then(release, release);
  }
  /** Every agent whose Knowledge Base this person looks after (switches or edits), for the admin overview. A person's own
   * default agent is theirs alone and never listed. */
  function overviewBots(auth: RequestAuth): KnowledgeOverviewBot[] {
    return (deps.bots?.() ?? []).filter((bot) => !bot.hidden && !bot.defaultBot?.person).flatMap((bot) => {
      const rights = rightsFor(auth, bot.id);
      const canEdit = rights.edit(), canSwitch = rights.canSwitch();
      return canEdit || canSwitch ? [{ botId: bot.id, name: bot.name, section: bot.section?.trim() ?? "", canEdit, canSwitch }] : [];
    });
  }
  function overview(auth: RequestAuth): KnowledgeBaseSummary[] {
    return overviewBots(auth).map(({ botId, name, section, canEdit, canSwitch }) => {
      const read = storeRead(botId, { list: true, enabled: true });
      const documents = read.documents!;
      return { botId, name, section, enabled: read.enabled!, canEdit, canSwitch,
        documents: documents.length, passages: documents.reduce((sum, document) => sum + document.passages.length, 0) };
    });
  }
  const askTimeoutMs = deps.askTimeoutMs ?? ASK_TIMEOUT_MS;
  /** Sets up one question from `documents` (read again before every model and embedding call) the way Ask answers it:
   * the same ranking, answer and checks, the same data-protection decision and guard, one question per agent at a
   * time. `allowed` is re-checked throughout, as Ask re-checks the asker's rights. `hostedReader`: the answer also goes
   * to a hosted model besides the agent's own (a hand-off's requester), so it is de-identified even when the agent's
   * engine is local. A refusal (null when `signal`, the asker going away, stopped it), or a session holding the
   * agent's lock until it is closed. */
  function beginAnswer(botId: string, question: string, options: {
    documents(): AskDocuments; allowed(): boolean; refused: { error: string }; signal: AbortSignal; hostedReader?: boolean;
  }): { outcome: AnswerOutcome | null } | { session: AnswerSession } {
    const refused = (status: number, body: { code?: string; error: string }): AnswerOutcome => ({ ok: false, status, body });
    const on = () => deps.knowledge.enabled(botId);
    if (draining.has(botId)) return { outcome: refused(409, { code: "knowledge_still_finishing", error: "The model is still finishing the previous question. Try again in a moment." }) };
    if (answering.has(botId)) return { outcome: refused(409, { error: "This Knowledge Base is answering a question. Try again when it finishes." }) };
    const scoped = options.documents();
    if (!scoped.length) return { outcome: refused(422, { error: "There are no searchable files in the selected scope." }) };
    const decision = deps.protection?.authorize(botId);
    if (deps.protection && !decision?.allowed) return { outcome: refused(403, MODEL_NOT_ALLOWED) };
    const writer = deps.writer(botId);
    if (!writer) return { outcome: refused(503, { error: "This agent needs a connected model that supports Knowledge Base answers." }) };
    // A clinic server masks for its own local model too (D7): the answer goes to colleagues as well as the asker, by
    // every path (Ask, the knowledge_base tool, the answer before a turn).
    const deidentify = deps.alwaysDeidentify?.() === true || decision?.destination.kind !== "local" || options.hostedReader === true;

    let timeout: AbortSignal | undefined;
    /** An error of the answer, as Ask answers it. */
    const failed = (error: unknown): AnswerOutcome | null => {
      if (options.signal.aborted) return null;
      if (error instanceof KnowledgeSwitchedOff) return refused(409, SWITCHED_OFF);
      if (error instanceof KnowledgeScopeChanged) return options.allowed() ? refused(409, SCOPE_CHANGED) : refused(403, options.refused);
      if (error instanceof DataProtectionRefusal) return error.reason === "unmasked-identifiers" ? refused(422, NOT_PROTECTED) : refused(403, MODEL_NOT_ALLOWED);
      if (error instanceof KnowledgeStoreVersionError) return refused(409, STORE_NEWER);
      if (error instanceof KnowledgeStoreUnavailable) return refused(503, STORE_UNAVAILABLE);
      if (timeout?.aborted) return refused(504, { error: "The model took too long to check the sources. Try one question or select fewer files." });
      if (error instanceof InvalidKnowledgeReply) {
        return refused(502, { error: "The model returned an unreadable answer. Try again or choose another model." });
      }
      return refused(503, MODEL_FAILED);
    };
    /** The same error, as a bridged call reports it: in failed's order. */
    const failure = (error: unknown): AskFailure => {
      if (options.signal.aborted) return { failed: "aborted" };
      if (error instanceof KnowledgeSwitchedOff) return { failed: "switched-off" };
      if (error instanceof KnowledgeScopeChanged) return { failed: "scope-changed" };
      if (error instanceof DataProtectionRefusal) return { failed: "refused", reason: error.reason };
      if (error instanceof KnowledgeStoreVersionError) return { failed: "store-newer" };
      if (error instanceof KnowledgeStoreUnavailable) return { failed: "store-unavailable" };
      if (timeout?.aborted) return { failed: "timeout" };
      return { failed: "failed" };
    };
    answering.add(botId);
    try {
      const embeddingUrl = deps.embeddingUrl?.(botId);
      // A clinic's own local model (a 120B model on one GPU, shared by everyone) needs well over 30 s for a question in
      // two parts: each part is answered and then checked against its source.
      const timeoutMs = askTimeoutMs;
      const limit = AbortSignal.timeout(timeoutMs);
      timeout = limit;
      const deadline = AbortSignal.any([options.signal, limit]);
      // Checked again before every model call and embedding request, not only at the start and the end: a file
      // removed (or access taken away) while an answer is running is never sent anywhere after that.
      const answeredFrom = new Set(scoped.map(fileKey));
      const sameFiles = () => {
        const now = options.documents();
        return now.length === answeredFrom.size && now.every((file) => answeredFrom.has(fileKey(file)));
      };
      const unchanged = () => {
        if (!options.allowed()) throw new KnowledgeScopeChanged();
        if (!on()) throw new KnowledgeSwitchedOff();
        if (!sameFiles()) throw new KnowledgeScopeChanged();
      };
      // A value held since these files were prepared, cut across their passages, fails the next call (heldCutSince).
      const since = heldCutSinceTexts(scoped, deidentify ? HOSTED_MASKING : LOCAL_MASKING);
      const cutSince = heldCutSince(scoped, deidentify ? HOSTED_MASKING : LOCAL_MASKING, since);
      if (embeddingUrl) removal?.note(botId, scoped, deidentify ? HOSTED_MASKING : LOCAL_MASKING);
      const keepAlive = embeddingUrl ? deps.embeddingKeepAlive?.(botId) : undefined;
      const ranking = embeddingUrl ? ollamaKnowledgeRanking(embeddingUrl, deadline, fetch, 8_000, deps.embeddingModel, keepAlive, undefined, since) : undefined;
      const permit = () => { unchanged(); cutSince(); };
      const rank: KnowledgeRanking | undefined = ranking ? Object.assign(
        (queries: string[], passages: string[], given?: readonly string[]) => { permit(); return given ? ranking(queries, passages, given) : ranking(queries, passages); },
        { cached: (passages: string[]) => { permit(); return ranking.cached(passages); } }) : undefined;
      const model = deps.embeddingModel ?? DEFAULT_EMBEDDING_MODEL;
      const held = (queries: readonly string[], passages: readonly string[]) => {
        const cut = since();
        return passages.some((passage) => cut.has(passage)) || heldInRankInputs(model, queries, passages);
      };
      const embedding = embeddingUrl ? { url: embeddingUrl, model, ...(keepAlive !== undefined ? { keepAlive } : {}), permit, held } : undefined;
      // A model on this machine or network gets one reply budget per question part; hosted models are never capped.
      const maxOutputTokens = KNOWLEDGE_REPLY_TOKENS * Math.max(1, questionParts(question).length);
      const call = (prompt: string) => {
        deadline.throwIfAborted();
        return writer.generateText(prompt, { signal: deadline, timeoutMs, responseFormat: "json_object", maxOutputTokens });
      };
      const guarded = deps.protection ? deps.protection.guard(botId, call) : call;
      const generate = (prompt: string) => {
        unchanged();
        cutSince();
        return guarded(prompt);
      };
      const finish = (result: { answer: KnowledgeAnswer } | { error: unknown }): AnswerOutcome | null => {
        if ("error" in result) return failed(result.error);
        try {
          if (options.signal.aborted) return null;
          if (!options.allowed()) return refused(403, options.refused);
          if (!on()) return refused(409, SWITCHED_OFF);
          if (!sameFiles()) return refused(409, SCOPE_CHANGED);
          return { ok: true, answer: decorate(result.answer, scoped, deidentify ? HOSTED_MASKING : LOCAL_MASKING), hosted: deidentify };
        } catch (error) {
          return failed(error);
        }
      };
      return { session: {
        question, documents: scoped, hosted: deidentify, individual: Boolean(embeddingUrl), generate, rank, embedding,
        signal: options.signal, timeout: limit, deadline, finish, failure, close: (work) => releaseWhenSettled(botId, work),
      } };
    } catch (error) {
      try {
        return { outcome: failed(error) };
      } finally {
        releaseWhenSettled(botId, undefined);
      }
    }
  }
  /** Ask's own answer on a session (TypeScript mode, and a conversation's): the pipeline here, raced by the deadline;
   * the lock let go once the pipeline settled. */
  async function answerOn(session: AnswerSession): Promise<AnswerOutcome | null> {
    let work: Promise<unknown> | undefined;
    try {
      let result: { answer: KnowledgeAnswer } | { error: unknown };
      try {
        const pending = answerFromKnowledge(session.question, session.documents, session.generate, session.rank, session.individual, { deidentify: session.hosted });
        work = pending;
        result = { answer: await untilAborted(pending, session.deadline) };
      } catch (error) {
        result = { error };
      }
      return session.finish(result);
    } finally {
      session.close(work);
    }
  }
  /** One question answered here, start to end (beginAnswer, then answerOn). Null when `signal` stopped it. */
  async function answer(botId: string, question: string, options: Parameters<typeof beginAnswer>[2]): Promise<AnswerOutcome | null> {
    const begun = beginAnswer(botId, question, options);
    if ("outcome" in begun) return begun.outcome;
    return await answerOn(begun.session);
  }
  /** Ask's steps before its body is read: no copy kept, the agent, the asker's right, the switch. True when the
   * request may go on; otherwise it was answered. A store that cannot be read throws, as for any route here. */
  function prelude({ res, auth, json }: RouteContext, botId: string): boolean {
    // Answers and file lists quote the agent's documents: no browser or proxy may keep a copy.
    if (typeof res.setHeader === "function") res.setHeader("cache-control", "private, no-store");
    if (!deps.exists(botId)) {
      json(res, 404, NO_SUCH_AGENT);
      return false;
    }
    if (!rightsFor(auth, botId).ask()) {
      json(res, 403, ASK_REFUSED);
      return false;
    }
    if (!deps.knowledge.enabled(botId)) {
      json(res, 409, SWITCHED_OFF);
      return false;
    }
    return true;
  }
  /** Ask once its body is read: the question and scope, the asker's right checked again, and the files now. */
  function askRequest(botId: string, ask: () => boolean, body: unknown): { refused: AskReply } | { request: AskRequest } {
    const input = askInput.safeParse(body);
    if (!input.success) return { refused: { status: 400, body: { error: "Enter a question of up to 2,000 characters and select valid files." } } };
    if (!ask()) return { refused: { status: 403, body: ASK_REFUSED } };
    const documents = searchable(botId);
    const scope = input.data.scope;
    const selected = new Set(scope?.documentIds);
    const allIds = new Set(documents.map(({ id }) => id));
    if ([...selected].some((id) => !allIds.has(id))) {
      return { refused: { status: 409, body: { code: "knowledge_scope_changed", error: "The selected files changed. Check the current files and ask again." } } };
    }
    const inScope = ({ id }: { id: string }) => !scope || selected.has(id) === (scope.mode === "only");
    return { request: { question: input.data.question, ...(scope ? { scope } : {}), documents, selected, inScope } };
  }
  /** What Ask sends for an outcome: a narrowed question's answer says which files it searched (read before it began). */
  function askReply(outcome: AnswerOutcome, { scope, documents, selected }: AskRequest): AskReply {
    if (!outcome.ok) return { status: outcome.status, body: outcome.body };
    return { status: 200, body: scope ? { ...outcome.answer, scope: { mode: scope.mode, files: documents.filter(({ id }) => selected.has(id)).map(({ id, name }) => ({ id, name })) } } : outcome.answer };
  }
  /** Ask in TypeScript mode, after its prelude. */
  async function askRoute({ req, res, auth, json, readBody }: RouteContext, botId: string) {
    const { ask } = rightsFor(auth, botId);
    const asked = askRequest(botId, ask, await readBody(req));
    if ("refused" in asked) return json(res, asked.refused.status, asked.refused.body);
    const { request } = asked;
    const cancel = new AbortController();
    const abort = () => cancel.abort();
    res.once("close", abort);
    try {
      const outcome = await answer(botId, request.question, {
        documents: () => searchable(botId).filter(request.inScope), allowed: ask, refused: ASK_REFUSED, signal: cancel.signal,
      });
      if (!outcome) return;
      const reply = askReply(outcome, request);
      return json(res, reply.status, reply.body);
    } finally {
      res.off("close", abort);
    }
  }
  const handle = async (ctx: RouteContext) => {
    const { req, res, url, path, method, auth, json, readBody } = ctx;
    if (path === "/api/knowledge-bases" && method === "GET") {
      if (typeof res.setHeader === "function") res.setHeader("cache-control", "private, no-store");
      return json(res, 200, { knowledgeBases: overview(auth) });
    }
    const match = KNOWLEDGE_ROUTE.exec(path);
    if (!match) return PASS;
    const botId = match[1]!;
    const target = match[2];
    const wantsOriginal = match[3] !== undefined;
    if (wantsOriginal && (method !== "GET" || !knowledgeId.safeParse(target).success)) return PASS;
    // Ask: the steps the Python app's forward runs too before it reads the body (askPrelude), then the rest.
    if (target === "ask" && method === "POST") return prelude(ctx, botId) ? askRoute(ctx, botId) : undefined;
    // Answers and file lists quote the agent's documents: no browser or proxy may keep a copy.
    if (typeof res.setHeader === "function") res.setHeader("cache-control", "private, no-store");
    if (!deps.exists(botId)) return json(res, 404, NO_SUCH_AGENT);
    const { edit, ask, canSwitch } = rightsFor(auth, botId);
    const on = () => deps.knowledge.enabled(botId);
    const view = () => viewOf(auth, botId);

    /** The original of a source this person may ask about, for opening it on its page. Rights, the switch and the Data
     * Room grant are checked before and again after the bytes are read. */
    const sendOriginal = async (id: string, revision: string) => {
      if (!ask()) return json(res, 403, { error: "You cannot ask this agent’s Knowledge Base." });
      if (!on()) return json(res, 409, SWITCHED_OFF);
      if (!/^[a-f\d]{32,64}$/u.test(revision)) return json(res, 400, { error: "Say which revision of the source to open." });
      const find = () => searchable(botId).find((document) => document.id === id);
      const document = find();
      if (!document?.revision) return json(res, 404, SOURCE_GONE);
      if (document.revision !== revision) {
        sourceIssue("stale_revision");
        return json(res, 409, SOURCE_CHANGED);
      }
      if (originals >= ORIGINALS_MAX) return json(res, 429, { error: "Several sources are opening right now. Try again in a moment." });
      originals++;
      const cancel = new AbortController();
      const abort = () => cancel.abort();
      res.once("close", abort);
      const deadline = AbortSignal.any([cancel.signal, AbortSignal.timeout(30_000)]);
      let found: { bytes: Uint8Array; kind: KnowledgeDocumentKind } | "changed" | null;
      try {
        if ("origin" in document) {
          const drive = await (deps.dataRoomOriginal?.(botId, id, deadline) ?? null);
          found = drive === null || drive === "changed" ? drive : { bytes: drive, kind: "pdf" };
        } else found = await deps.knowledge.original(botId, id);
      } catch (error) {
        if (cancel.signal.aborted) return;
        if (error instanceof KnowledgeStoreUnavailable) throw error;
        sourceIssue(deadline.aborted ? "timeout" : "fetch_failed");
        return json(res, deadline.aborted ? 504 : 502, { error: "The original file could not be fetched right now. Try again." });
      } finally {
        originals--;
        res.off("close", abort);
      }
      if (cancel.signal.aborted) return;
      if (found === "changed") {
        sourceIssue("drive_changed");
        return json(res, 409, SOURCE_CHANGED);
      }
      if (!found) {
        sourceIssue("unavailable");
        return json(res, 404, SOURCE_GONE);
      }
      // Access, the switch or the Data Room grant may have been taken away while the file was read.
      if (!ask()) return json(res, 403, { error: "You cannot ask this agent’s Knowledge Base." });
      if (!on()) return json(res, 409, SWITCHED_OFF);
      const still = find();
      if (!still?.revision) return json(res, 404, SOURCE_GONE);
      if (still.revision !== revision) return json(res, 409, SOURCE_CHANGED);
      res.writeHead(200, originalHeaders(found.kind, still.name, Buffer.from(found.bytes.buffer, found.bytes.byteOffset, found.bytes.byteLength)));
      res.end(found.bytes);
    };
    /** The answer to an upload, text or document. `written`: the Python app's answer to a document it wrote, whose
     * same-name id is of the file it read under its lock (a read here now could see a later write). */
    const uploaded = async (result: ReturnType<KnowledgeStore["add"]> | ReturnType<KnowledgeStore["addDocument"]>, name: string, written?: { documentId?: string }, ocrStopped = false) => {
      if (result === "replace-missing") return json(res, 409, { code: "knowledge_scope_changed", error: "The file you chose to replace is no longer in the Knowledge Base." });
      if (result === "same-name") {
        return json(res, 409, { code: "knowledge_same_name", documentId: written ? written.documentId : deps.knowledge.sameName(botId, name), error: "A source with this name already exists. Replace it, or rename the new file." });
      }
      if (result === "same-content") return json(res, 409, { error: "A source with the same content is already in this Knowledge Base." });
      if (result === "unsearchable") return json(res, 422, { error: "This file has no searchable text." });
      if (result === "full") return json(res, 422, { error: "This Knowledge Base holds up to 32 files." });
      prepareVectors(botId);
      return json(res, 200, { ...(await view()), ...(ocrStopped ? { ocrStopped: true } : {}) });
    };

    if (wantsOriginal) return sendOriginal(target!, url.searchParams.get("revision") ?? "");
    if (!target && method === "GET") {
      const body = await view();
      if (body.canAsk && body.enabled) prepareVectors(botId);
      return json(res, 200, body);
    }
    if (target === "enabled" && method === "PUT") {
      if (!canSwitch()) return json(res, 403, { error: "Only an admin or the manager of this agent’s department can switch its Knowledge Base on or off." });
      const input = z.object({ enabled: z.boolean() }).strict().safeParse(await readBody(req));
      if (!input.success) return json(res, 400, { error: "Say whether the Knowledge Base is on (enabled: true or false)." });
      if (!canSwitch()) return json(res, 403, { error: "Only an admin or the manager of this agent’s department can switch its Knowledge Base on or off." });
      deps.knowledge.setEnabled(botId, input.data.enabled);
      if (input.data.enabled && ask()) prepareVectors(botId);
      return json(res, 200, await view());
    }
    if (!target && method === "POST") {
      if (!edit()) return json(res, 403, { error: "You cannot edit this agent’s Knowledge Base." });
      if (!on()) return json(res, 409, SWITCHED_OFF);
      const upload = uploadInput.safeParse(await readBody(req));
      if (!upload.success) return json(res, 400, { error: "Choose a UTF-8 TXT, Markdown, or CSV file up to 128 KB." });
      if (!edit()) return json(res, 403, { error: "You cannot edit this agent’s Knowledge Base." });
      const { replaces, ...file } = upload.data;
      return uploaded(deps.knowledge.add(botId, file, replaces), file.name);
    }
    if ((target === "pdf" || target === "document") && method === "POST") {
      if (!edit()) return json(res, 403, { error: "You cannot edit this agent’s Knowledge Base." });
      if (uploadOff(botId)) return json(res, 409, SWITCHED_OFF);
      const pdfOnly = target === "pdf";
      const name = (pdfOnly ? knowledgePdfName : knowledgeDocumentName).safeParse(url.searchParams.get("name") ?? "");
      const replaces = url.searchParams.get("replaces") ?? undefined;
      const kind = name.success ? knowledgeDocumentKind(name.data) : null;
      if (!name.success || !kind || (replaces !== undefined && !knowledgeId.safeParse(replaces).success)) {
        return json(res, 400, { error: pdfOnly ? "Give the PDF a file name ending in .pdf." : `Give the file a name ending in ${Object.keys(KNOWLEDGE_DOCUMENT_EXTENSIONS).join(", ")}.` });
      }
      const type = String(req.headers["content-type"] ?? "");
      if (pdfOnly ? !/^application\/pdf\s*(?:;|$)/iu.test(type) : !acceptedType(kind, type)) {
        return json(res, 415, { error: pdfOnly ? "Send the PDF itself as the body, as application/pdf." : "Send the file itself as the body, as application/octet-stream." });
      }
      const limit = KNOWLEDGE_DOCUMENT_LIMITS[kind];
      const tooLarge = { error: `Choose ${KIND_NAMES[kind]} up to ${limit / MIB} MB.` };
      if (Number(req.headers["content-length"] ?? 0) > limit) {
        // The rest of a refused body is never read.
        if (typeof res.setHeader === "function") res.setHeader("connection", "close");
        return json(res, 413, tooLarge);
      }
      const bytes = await rawBody(req, limit);
      if (!bytes) return json(res, 413, tooLarge);
      if (!looksLike(kind, bytes)) return json(res, 422, { code: codeFor(kind, "unreadable"), error: `This file is not ${KIND_NAMES[kind]}.` });
      if (documentReads >= DOCUMENT_READS_MAX) return json(res, 429, { error: `Other ${kind === "pdf" ? "PDFs" : "files"} are being read right now. Try again in a moment.` });
      const writes = deps.knowledge.writer === "app" ? deps.writes : undefined;
      if (deps.knowledge.writer === "app" && !writes) throw new Error("The Python app writes the Knowledge Base, but the document upload has no writer RPC");
      documentReads++;
      // The uploader gone, the read is stopped and its slot freed at once.
      const gone = new AbortController();
      const leave = () => gone.abort();
      res.once("close", leave);
      // While the app writes the store, the slot is held until the writer RPC settles, so this bounds how many bodies
      // (a document and its passages) are in flight at once.
      try {
        let read: Awaited<ReturnType<typeof readDocument>>;
        try {
          read = await readDocument(kind, bytes, KNOWLEDGE_DOCUMENT_SECTIONS, gone.signal);
        } catch {
          read = { refused: "unreadable" };
        } finally {
          if (!writes) documentReads--;
        }
        if (gone.signal.aborted) return;
        if ("refused" in read) return json(res, 422, refusedRead(kind, read.refused));
        const sections = read.sections;
        if (sections.some(({ page }) => !Number.isInteger(page) || page < 1 || page > KNOWLEDGE_DOCUMENT_SECTIONS)) return json(res, 422, refusedRead(kind, "unreadable"));
        if (sections.reduce((size, { text }) => size + Buffer.byteLength(text), 0) > KNOWLEDGE_PDF_TEXT_LIMIT) return json(res, 422, TOO_MUCH_TEXT(kind));
        const { passages, pages, labels } = documentPassages(name.data, kind, sections);
        if (!passages.length) return json(res, 422, noText(kind, read.ocr));
        const document = { name: name.data, kind, passages, pages, ...(labels ? { labels } : {}) };
        if (writes) {
          // Only on the way to the app: this server's own store takes whatever the text made, as it always has.
          if (passagesOver(passages, KNOWLEDGE_PDF_PASSAGES_LIMIT)) return json(res, 422, TOO_MUCH_TEXT(kind));
          // The app checks the right to edit and the switch again under the agent's lock, then adds the document.
          const written = await writes.addDocument(auth, path, { bot: botId, ...document, ...(replaces !== undefined ? { replaces } : {}), bytes });
          if ("failed" in written) return json(res, written.failed, { error: written.error });
          if ("status" in written) return json(res, written.status, written.body);
          return uploaded(written.result, name.data, written, read.ocrStopped);
        }
        if (!edit()) return json(res, 403, { error: "You cannot edit this agent’s Knowledge Base." });
        if (!on()) return json(res, 409, SWITCHED_OFF);
        return uploaded(deps.knowledge.addDocument(botId, { ...document, bytes }, replaces), name.data, undefined, read.ocrStopped);
      } finally {
        res.off("close", leave);
        if (writes) documentReads--;
      }
    }
    if (target === "damaged" && method === "DELETE") {
      if (!edit()) return json(res, 403, { error: "You cannot edit this agent’s Knowledge Base." });
      deps.knowledge.clearDamaged(botId);
      return json(res, 200, await view());
    }
    if (target && knowledgeId.safeParse(target).success && method === "GET") {
      if (!edit()) return json(res, 403, { error: "You cannot edit this agent’s Knowledge Base." });
      const document = deps.knowledge.list(botId).find(({ id }) => id === target);
      if (!document) return json(res, 404, { error: "This source is no longer in the Knowledge Base." });
      return json(res, 200, { id: document.id, name: document.name, text: document.text ?? null });
    }
    if (target && knowledgeId.safeParse(target).success && method === "PATCH") {
      if (!edit()) return json(res, 403, { error: "You cannot edit this agent’s Knowledge Base." });
      const input = knowledgeEdit.safeParse(await readBody(req));
      if (!input.success) return json(res, 400, { error: `Give the file a name ending in ${KNOWN_EXTENSIONS}, or UTF-8 text up to 128 KB.` });
      if (!edit()) return json(res, 403, { error: "You cannot edit this agent’s Knowledge Base." });
      const edited = deps.knowledge.edit(botId, target, input.data);
      switch (edited.result) {
        case "missing": return json(res, 404, { code: "knowledge_scope_changed", error: "This source is no longer in the Knowledge Base." });
        case "same-name": return json(res, 409, { code: "knowledge_same_name", error: "Another source already has this name. Choose another name." });
        case "same-content": return json(res, 409, { error: "A source with the same content is already in this Knowledge Base." });
        case "unsearchable": return json(res, 422, { error: "This text has no searchable words." });
        case "other-type": return json(res, 422, { code: "knowledge_other_type", error: `Keep the file type when renaming (${KNOWN_EXTENSIONS}): the type decides how the file is read.` });
        case "not-text": return json(res, 422, { code: "knowledge_not_text", error: notTextError(deps.knowledge.list(botId).find(({ id }) => id === target)?.kind) });
        case "unchanged": return json(res, 200, { ...(await view()), editedId: target });
        case "edited": {
          if (ask() && on()) prepareVectors(botId);
          return json(res, 200, { ...(await view()), editedId: edited.id });
        }
      }
    }
    if (target && knowledgeId.safeParse(target).success && method === "DELETE") {
      if (!edit()) return json(res, 403, { error: "You cannot edit this agent’s Knowledge Base." });
      if (!deps.knowledge.remove(botId, target)) return json(res, 404, { error: "This source is no longer in the Knowledge Base." });
      return json(res, 200, await view());
    }
    return PASS;
  };
  /** A store error as the routes answer it (409 newer, 503 unavailable); any other error is thrown on. */
  const storeError = (ctx: RouteContext, error: unknown) => {
    const refusal = storeRefusal(error);
    if (refusal === "newer") return ctx.json(ctx.res, 409, STORE_NEWER);
    if (refusal === "unavailable") return ctx.json(ctx.res, 503, STORE_UNAVAILABLE);
    throw error;
  };
  const routes: RouteHandler = async (ctx) => {
    try {
      return await handle(ctx);
    } catch (error) {
      return storeError(ctx, error);
    }
  };
  const askPrelude = async (ctx: RouteContext): Promise<boolean> => {
    const match = KNOWLEDGE_ROUTE.exec(ctx.path);
    if (ctx.method !== "POST" || match?.[2] !== "ask" || match[3] !== undefined) throw new Error("askPrelude: not a Knowledge Base question");
    try {
      return prelude(ctx, match[1]!);
    } catch (error) {
      storeError(ctx, error);
      return false;
    }
  };
  /** Whether an upload is refused here as switched off. A damaged file that says so, while the Python app writes, is the
   * app's to refuse: it sets the file aside under its lock first, as this server does when it writes. */
  const uploadOff = (botId: string) =>
    !deps.knowledge.enabled(botId) && !(deps.knowledge.writer === "app" && deps.knowledge.state(botId) === "damaged");
  /** A write's steps before its body is read, as `handle` takes them: no copy kept, the agent, the right (canSwitch for
   * the switch, edit for the rest) and, for an upload only, the switch; a store that cannot be read is refused as the
   * routes refuse it. Every write but the PDF upload, which stays here. */
  const writePrelude = async (ctx: RouteContext): Promise<boolean> => {
    const match = KNOWLEDGE_ROUTE.exec(ctx.path);
    const write = match && match[3] === undefined ? preludedWrite(ctx.method, match[2]) : null;
    if (!match || !write) throw new Error("writePrelude: not a Knowledge Base write");
    const { res, auth, json } = ctx;
    const botId = match[1]!;
    try {
      if (typeof res.setHeader === "function") res.setHeader("cache-control", "private, no-store");
      if (!deps.exists(botId)) {
        json(res, 404, NO_SUCH_AGENT);
        return false;
      }
      const { edit, canSwitch } = rightsFor(auth, botId);
      if (write === "enabled" ? !canSwitch() : !edit()) {
        json(res, 403, write === "enabled" ? CANNOT_SWITCH : CANNOT_EDIT);
        return false;
      }
      if (write === "upload" && uploadOff(botId)) {
        json(res, 409, SWITCHED_OFF);
        return false;
      }
      return true;
    } catch (error) {
      storeError(ctx, error);
      return false;
    }
  };
  /** The agent's file for the app's read of the bytes it could not read itself (`digest`), never set aside here. */
  function inspected(botId: string, digest: string): KnowledgeWriteRead {
    try {
      const read = deps.knowledge.inspect(botId, digest);
      if (read.state === "ok") return { documents: read.documents, enabled: read.enabled };
      return read.state === "damaged" ? { damaged: true } : { changed: true };
    } catch (error) {
      const refusal = storeRefusal(error);
      if (refusal) return { refused: refusal };
      throw error;
    }
  }
  const write: KnowledgeWriteSources = {
    writer: deps.knowledge.writer,
    rights: (auth, botId, dataRoom) => deps.exists(botId) ? { exists: true, ...rightsNow(auth, botId, dataRoom) } : { exists: false },
    nameKeys: (names) => names.map(nameKey),
    store: inspected,
    readiness: modelAndReadiness,
    prepareVectors,
  };
  const host: KnowledgeReadSources = {
    facts: (auth, botId, dataRoom) => deps.exists(botId) ? { exists: true, ...rightsNow(auth, botId, dataRoom) } : { exists: false },
    overviewBots,
    writer: deps.knowledge.writer,
    inspect: inspected,
    store(botId, want) {
      try {
        if (deps.knowledge.writer === "app" && (want.list || want.enabled) && deps.knowledge.state(botId) === "damaged") return { damaged: true };
        return storeRead(botId, want);
      } catch (error) {
        const refusal = storeRefusal(error);
        if (refusal) return { refused: refusal };
        throw error;
      }
    },
    readiness: modelAndReadiness,
    prepareVectors,
  };
  /** An agent's own Knowledge Base in its conversations (server/routes/knowledge-base-chat.ts): its own files only, never
   * the Data Room, whose own tool and rules stay apart. */
  const chat: KnowledgeBaseChat = {
    ready(botId) {
      try {
        return deps.exists(botId) && deps.knowledge.enabled(botId) && deps.knowledge.list(botId).length > 0;
      } catch {
        return false;
      }
    },
    async ask(botId, question, options) {
      if (!deps.exists(botId)) return { ok: false, status: 404, body: { error: "No such agent." } };
      if (!options.allowed()) return { ok: false, status: 403, body: options.refused };
      try {
        if (!deps.knowledge.enabled(botId)) return { ok: false, status: 409, body: SWITCHED_OFF };
        return await answer(botId, question, { ...options, documents: () => deps.knowledge.list(botId) });
      } catch (error) {
        if (error instanceof KnowledgeStoreVersionError) return { ok: false, status: 409, body: STORE_NEWER };
        if (error instanceof KnowledgeStoreUnavailable) return { ok: false, status: 503, body: STORE_UNAVAILABLE };
        throw error;
      }
    },
  };
  /** Ask answered by the Python app (knowledge-ask-bridge.ts): after its prelude here and its body read, the same
   * steps as askRoute up to the session, and the outcome as askRoute sends it. */
  const ask = createKnowledgeAskBridge({
    start(auth, botId, body, signal) {
      try {
        const { ask: allowed } = rightsFor(auth, botId);
        const asked = askRequest(botId, allowed, body);
        if ("refused" in asked) return asked;
        const { request } = asked;
        const begun = beginAnswer(botId, request.question, {
          documents: () => searchable(botId).filter(request.inScope), allowed, refused: ASK_REFUSED, signal,
        });
        if ("session" in begun) return { request, session: begun.session };
        return begun.outcome ? { refused: askReply(begun.outcome, request) } : { gone: true };
      } catch (error) {
        const refusal = storeRefusal(error);
        if (refusal === "newer") return { refused: { status: 409, body: STORE_NEWER } };
        if (refusal === "unavailable") return { refused: { status: 503, body: STORE_UNAVAILABLE } };
        throw error;
      }
    },
    answer: answerOn,
    reply: askReply,
    failed: { status: 503, body: MODEL_FAILED },
    appRanks: deps.appVectors?.rank === true,
    onDistrust: () => { appDistrusted = true; },
  });
  return { routes, chat, host, ask, askPrelude, writePrelude, write, prepareDataRoomVectors: (botId: string) => prepareVectors(botId, true), sweepVectors: async () => removal?.sweep() };
}

export function createBotKnowledgeRoutes(deps: BotKnowledgeDeps): RouteHandler {
  return createBotKnowledge(deps).routes;
}
