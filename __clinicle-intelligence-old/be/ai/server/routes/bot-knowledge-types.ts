// The shapes routes/bot-knowledge.ts and its callers share: an answer and its session, and what the Python app asks
// of the Knowledge Base while it reads, asks or writes one. Types only.
import type { KnowledgeAnswer, KnowledgeBaseSummary, KnowledgeBaseView, KnowledgeReadiness } from "../../shared/knowledge-base.ts";
import type { KnowledgeRanking } from "../knowledge-base/embeddings.ts";
import type { KnowledgeStore, KnowledgeStoreWriter } from "../knowledge-base/store.ts";
import type { DataProtectionRefusal } from "../data-protection/guard.ts";
import type { DataRoomDocument } from "../data-room/sync.ts";
import type { RequestAuth } from "../request-auth.ts";

/** What one answer came to: the answer with its sources filled in from stored data, or why there is none, in the words
 * and status Ask sends. `hosted`: it was de-identified, so text taken from it for a model stays masked the same way. */
export type AnswerOutcome =
  | { ok: true; answer: KnowledgeAnswer; hosted: boolean }
  | { ok: false; status: number; body: { code?: string; error: string } };

export interface KnowledgeBaseChat {
  /** The agent's own Knowledge Base is on and holds at least one file. */
  ready(botId: string): boolean;
  /** Ask's answer from the agent's own files. Null when `signal` stopped it. */
  ask(botId: string, question: string, options: { allowed(): boolean; refused: { error: string }; signal: AbortSignal; hostedReader?: boolean }): Promise<AnswerOutcome | null>;
}

/** The files an answer searches: the agent's own, and the Data Room's for Ask. */
export type AskDocuments = Array<ReturnType<KnowledgeStore["list"]>[number] | DataRoomDocument>;
/** A status and body, as Ask answers them. */
export interface AskReply { status: number; body: unknown }
/** Why a model call or ranking of a bridged answer failed, in the order Ask maps the error (AnswerSession.failure). */
export type AskFailure =
  | { failed: "switched-off" | "scope-changed" | "store-newer" | "store-unavailable" | "timeout" | "aborted" | "failed" }
  | { failed: "refused"; reason: DataProtectionRefusal["reason"] };
/** One question being answered, set up by beginAnswer while it holds the agent's lock (Slice 4b2 of the Python
 * migration). Ask, an agent's conversations and the Python app's bridge (knowledge-ask-bridge.ts) all answer on one,
 * so every step that sends, checks or records is the same for each. */
export interface AnswerSession {
  /** The question as given (Ask's trimmed), and the files in scope as read when it began. */
  question: string;
  documents: AskDocuments;
  /** De-identified, as for a hosted model. */
  hosted: boolean;
  /** One question part at a time (the agent ranks by meaning on its own Ollama). */
  individual: boolean;
  /** One model call: the asker's rights, the switch and the files checked again, then the data-protection guard and
   * the agent's model, within the deadline. */
  generate(prompt: string): Promise<string>;
  /** Ranking by meaning, after the same checks; absent without a local embedding model. */
  rank?: KnowledgeRanking;
  /** With `rank`: where it sends (Slice 4d2, for the Python app ranking itself); `permit`, the checks `rank` makes
   * before it ranks; `held`, whether a batch may not be sent or stored now: a value held since is in one of these
   * queries or passages (heldInRankInputs), or runs into a passage from its neighbour (heldCutSince). */
  embedding?: { url: string; model: string; keepAlive?: number | string; permit(): void; held(queries: readonly string[], passages: readonly string[]): boolean };
  /** The asker going away; the time limit; either of them. */
  signal: AbortSignal;
  timeout: AbortSignal;
  deadline: AbortSignal;
  /** What the answer comes to as Ask answers it: once answered, the checks again and the sources filled in from
   * stored data; or the error mapped. Null when the asker went away. */
  finish(result: { answer: KnowledgeAnswer } | { error: unknown }): AnswerOutcome | null;
  /** The error a bridged call failed with, as finish maps it (in the same order). */
  failure(error: unknown): AskFailure;
  /** Lets the agent's lock go once `work` (what the answer still runs) settled, or after drainLimitMs. */
  close(work: Promise<unknown> | undefined): void;
}
/** Ask once its body is read: the question, the scope asked for and the files as read then. */
export interface AskRequest {
  question: string;
  scope?: { mode: "only" | "except"; documentIds: string[] };
  documents: AskDocuments;
  selected: ReadonlySet<string>;
  inScope(document: { id: string }): boolean;
}

export type StoredDocuments = ReturnType<KnowledgeStore["list"]>;
/** What a person may do with one agent's Knowledge Base, and the Data Room's files its view shows them. */
export interface KnowledgeRights {
  canEdit: boolean;
  canAsk: boolean;
  canSwitch: boolean;
  dataRoom?: NonNullable<KnowledgeBaseView["dataRoom"]>;
}
export type KnowledgeFacts = { exists: false } | ({ exists: true } & KnowledgeRights);
/** One agent on the Knowledge Bases overview, before its files are read. */
export type KnowledgeOverviewBot = Pick<KnowledgeBaseSummary, "botId" | "name" | "section" | "canEdit" | "canSwitch">;
/** Which of the store's reads to make, always in this order: the files, the damaged copies, the switch. */
export interface KnowledgeStoreWant { list?: boolean; damaged?: boolean; enabled?: boolean }
export interface KnowledgeStoreRead {
  documents?: StoredDocuments;
  damaged?: KnowledgeBaseView["damaged"] | null;
  enabled?: boolean;
}
/** The store's reads, or the store error the routes answer instead (409 newer, 503 unavailable). While the Python app
 * writes the store, `{damaged: true}` alone when the files or the switch were asked and the file does not parse: this
 * server sets nothing aside then, and the app does it under its lock. */
export type KnowledgeStoreAnswer = KnowledgeStoreRead | { refused: "newer" | "unavailable" } | { damaged: true };
/** The view's model and readiness, for someone who may ask a Knowledge Base that is switched on. */
export type KnowledgeAnswering = Pick<KnowledgeBaseView, "model"> & { readiness: KnowledgeReadiness };
/** The Knowledge Base view's and overview's own steps, for the Python app's host socket (python-app/host.ts, Slice 4a):
 * the same functions the routes below run, so the two runtimes cannot drift. */
export interface KnowledgeReadSources {
  /** Whether the agent exists and what `auth` may do with its Knowledge Base; the Data Room view too when `dataRoom`. */
  facts(auth: RequestAuth, botId: string, dataRoom: boolean): KnowledgeFacts;
  overviewBots(auth: RequestAuth): KnowledgeOverviewBot[];
  /** The store's writer: "app" while the Python app writes it. */
  writer: KnowledgeStoreWriter;
  /** The store read as the routes read it: a file that does not parse is set aside here, unless the app writes the
   * store. */
  store(botId: string, want: KnowledgeStoreWant): KnowledgeStoreAnswer;
  /** While the app writes the store, the file as read here for the app's own read, which sets it aside if Node says
   * those bytes (`digest`) do not parse: as KnowledgeWriteSources.store answers. */
  inspect(botId: string, digest: string): KnowledgeWriteRead;
  readiness(botId: string): Promise<KnowledgeAnswering>;
  /** What GET .../knowledge starts when the person may ask a Knowledge Base that is on. */
  prepareVectors(botId: string): void;
}

/** The agent's file as this server reads it for the Python app writing it, never set aside, and only while
 * it still holds the bytes the app read: their files and switch, that they do not parse (the app then sets the file
 * aside under its lock), that the file holds other bytes now (or none), or the store error the routes answer. */
export type KnowledgeWriteRead = { documents: StoredDocuments; enabled: boolean } | { damaged: true } | { changed: true } | { refused: "newer" | "unavailable" };
/** What the Python app asks while it writes an agent's Knowledge Base (python-app/host.ts): the rights as the
 * write routes check them again after the body, the duplicate-name keys on this server's Unicode tables, the file as
 * read here, and the reply view's model, readiness and vectors. */
export interface KnowledgeWriteSources {
  /** The store's writer: the app's questions are answered only while it is "app". */
  writer: KnowledgeStoreWriter;
  /** Whether the agent exists and what `auth` may do with it now; the visibility gate is not asked again, as the routes
   * do not ask it again either. */
  rights(auth: RequestAuth, botId: string, dataRoom: boolean): KnowledgeFacts;
  /** store.ts nameKey of each name. */
  nameKeys(names: readonly string[]): string[];
  /** `digest`: the SHA-256, in hex, of the bytes the app read and could not read itself. */
  store(botId: string, digest: string): KnowledgeWriteRead;
  readiness(botId: string): Promise<KnowledgeAnswering>;
  prepareVectors(botId: string): void;
}
