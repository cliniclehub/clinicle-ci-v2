// Ask answered by the Python app (be/app) on this server's own steps: Slice 4b2 of
// devops/docs/system_docs/python-backend-migration-analysis.md (spec: docs/migration/specs/slice-4b2-ask-bridge.md).
// The app runs the answer's pipeline; everything that decides, sends, records, reads or answers stays here, on the
// session and the per-agent lock Ask holds in TypeScript mode (routes/bot-knowledge.ts AnswerSession). While this server
// holds the forwarded request open, the app asks about that request alone on the host socket (python-app/host.ts
// `/v1/kb-ask-*`), and the caller is only ever answered here, through `respond` (forward.ts never sends the app's reply):
// - begin: Ask's steps once its body is read, with the body this server read (never one from the app), up to the
//   lock: the question, the files in scope, the masking, one part at a time or not, ranking or not. Ask's refusal is
//   answered here. So is the question itself when the app could rebuild a held secret from it (held secrets never
//   leave this process) or a query written from its parts holds one, when the app has no room for another answer
//   (`busy`), or once it is distrusted: the app is told only that the request is answered.
// - cached: which of the answer's passages, named by the hash the vector database stores each under, have a vector
//   already (Ask's own `cached`, which the pipeline asks before it chooses the pool it ranks); no text crosses, and a
//   hash of no passage this server prepared, or of one holding a value held since, decides the outcome (503). A
//   ranking's passages too large to send back as text are named the same way, and read as their texts here.
// - generate, rank: one model call or ranking at a time, each Ask's own. The first that fails decides the outcome as
//   Ask maps that error then, this server answers the request with it at once, and nothing more is sent. The model is
//   sent only the pipeline's own prompt, written here by its builders from what the app's text shows, once that text is
//   byte for byte what they write and every value it shows came from this answer: the question and its parts as
//   masked, the plans and translations the model gave, the passages this server prepared, quotes of them cut only as
//   the pipeline cuts one (answer.ts pipelineQuote: where a model's quote is found, or a sentence), the files'
//   language (503 otherwise). It is no longer than any the pipeline builds over these files, with no longer run of
//   characters than its texts have, and, for an answer de-identified, one de-identifying would not change, whatever the
//   model (a clinic masks for its own too), refused as Ask refuses it for a hosted model (422). Queries are held to the
//   length, the run and de-identifying, and each is one the pipeline itself ranks, from the same values: the question
//   or a part as masked, a part with its context (`part (context)`), a translation given, or one with the first's of
//   its reply (`translation (prior)`) (503 otherwise, and the app is distrusted, whatever the query holds). A text
//   holding a held secret is never sent, a model's reply holding one, or proposing or translating what a query holding
//   one would be joined from, is never given to the app, and a passage this server did not prepare is never ranked:
//   each decides the outcome (503).
// - finish: the app's answer, checked against the question and the files as this server prepares them (parts the
//   pipeline could ask, sources it prepared, quotes cut from them as the pipeline cuts one), then Ask's checks after
//   an answer and its sources filled in from stored data; or the outcome decided before. Answered here.
// While the app ranks (OMB_PYTHON_VECTORS, Slice 4d2), `rank` is refused (503) and the app asks instead:
// - rankPermit: every check `rank` makes, on the same texts, with the same distrust, and the ranking's own checks of
//   the asker's rights, the switch, the files and the passages (the session's `permit`); it counts as a call.
// - rankCheck: before each batch it sends the embedding model, and before it stores vectors, naming the permitted
//   queries and passages by place: whether a value held since is in one, as the model is sent it, or runs into one from
//   its neighbour (`held`). Once one is, this ranking sends and stores nothing more (the app answers on without it, as
//   Ask does), and no ranking of the answer is permitted again. No text crosses in either question or its answer.
// A question the host socket cannot read, or the app's reply before this server's answer, stops the answer as Ask stops
// on an error (503). At the deadline this server answers the request itself (504). The lock is let go once the answer
// is finished or its request ended, and every call it started settled.
// Kept differences, each failing closed: a model's reply that leads to a prompt or query de-identifying would change (a
// translation holding a phone number) is refused where TypeScript mode sends it to a local model, and for a hosted model
// it is refused here, before the guard's own refused record is written; a held secret in a part's question, a reply or a
// query joined from one, or a value held since the answer began in a prompt, a query or a passage looked up or ranked,
// is 503 where TypeScript mode masks it and carries on.
import { z } from "zod";

import type { KnowledgeAnswer, KnowledgeAnswerPart } from "../../shared/knowledge-base.ts";
import { HELD_SECRET_MASK, heldSecretsGeneration, scrubHeldSecrets } from "../../shared/redact.ts";
import { deidentify } from "../data-protection/deidentify.ts";
import { DataProtectionRefusal } from "../data-protection/guard.ts";
import { BATCH_SIZE, idFor } from "../knowledge-base/embeddings.ts";
import {
  HOSTED_MASKING, InvalidKnowledgeReply, LOCAL_MASKING, answerPartsPossible, givenQuotes, givenTranslations, heldForms, heldInRanking, heldInReply,
  heldInText, heldLeftInReply, heldLeftInText, knowledgeCallLimits, knowledgePromptAgain, knowledgePromptText, longestRun, partRequests,
  pipelineQuote, plannedRequests, questionParts, readKnowledgePrompt, searchablePassages, supersededDocuments, translationLanguage, type HeldLeft,
  type KnowledgePrompt, type KnowledgePromptRow, type Masking,
} from "../knowledge-base/answer.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { AnswerOutcome, AnswerSession, AskFailure, AskReply, AskRequest } from "./bot-knowledge.ts";

/** Model calls and rankings one bridged answer may make. Ask's pipeline makes at most 106: two to plan the parts, two
 * to translate the queries, one `cached`, one ranking, then, one part at a time, up to ten per part for eight parts (two selections
 * with a retry each, the verification, the check alone and the conflict's, two calls each) and ten for each of two
 * follow-ups. One past the cap decides the outcome (503). */
export const ASK_CALLS_MAX = 128;

/** The most a begin spends, in milliseconds on this server's event loop, checking the question and the files for held
 * secrets before it answers the Ask here instead (as TypeScript mode answers it), past one file's own check. */
export const HELD_CHECK_MS = 10;

export function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** A host question this request's answer refuses now: 400 for one it can never take, 409 for one out of turn. */
export interface AskOutOfTurn { refuse: 400 | 409; reason: string }
/** The request is answered, here: Ask's refusal, the question answered here, or the request ended. */
export interface AskEnded { ended: true }
/** What begin gives the app: the session to answer on, or that the request is answered. `library` lists every file
 * the agent's Ask could search now, in scope or not; `heldEpoch` changes whenever what the held secrets are does. */
export type AskBegun =
  | AskEnded
  | { session: { question: string; documents: Array<{ id: string; name: string; passages: string[] }>; hosted: boolean; individual: boolean; ranking: boolean; library: string[]; heldEpoch: number;
    /** While the app ranks (Slice 4d2) and the answer ranks: the loopback Ollama it embeds with, and how. */
    embedding?: { url: string; model: string; keepAlive?: number | string } } };
/** The forwarded request begin is asked about, as forward.ts holds it (host.ts InflightRequest). */
export interface AskBeginRequest {
  auth: RequestAuth;
  /** The agent the request's path names. */
  botId: string;
  /** The body this server read. */
  body: unknown;
  /** Aborted once the request ends: answered, failed here, or its caller gone. */
  signal: AbortSignal;
  /** This server's own answer to the request, unless it was answered already. */
  respond(status: number, body: unknown): boolean;
}

/** A ranking's passages as the app names them: their texts, or their hashes (embeddings.ts idFor) when the texts are
 * too large to send back. */
export type AskPassages = string[] | { ids: string[] };

/** The host socket's Knowledge Base answer questions, per forwarded request (its id). */
export interface KnowledgeAskSources {
  /** `busy`: the app has no room for another answer now, so this server answers this one. */
  begin(rid: string, request: AskBeginRequest, options?: { busy?: boolean }): Promise<AskBegun | AskOutOfTurn>;
  generate(rid: string, prompt: string): Promise<{ reply: string } | AskFailure | AskOutOfTurn>;
  /** Which of these passages (their hashes, embeddings.ts idFor) have a vector already. */
  cached(rid: string, ids: string[]): Promise<{ cached: boolean[] } | AskFailure | AskOutOfTurn>;
  rank(rid: string, queries: string[], passages: AskPassages): Promise<{ output: number[][] | null } | AskFailure | AskOutOfTurn>;
  /** Only while the app ranks (Slice 4d2): `rank`'s checks, before the app ranks these itself. */
  rankPermit?(rid: string, queries: string[], passages: AskPassages): Promise<{ permit: true } | AskFailure | AskOutOfTurn>;
  /** Only while the app ranks: whether it may send, or store, the permitted queries and passages at these places. */
  rankCheck?(rid: string, queries: number[], passages: number[]): { send: true } | { held: true } | AskFailure | AskOutOfTurn;
  /** `{answer}`, `{error: "invalid-reply"}` (the model's reply never parsed) or `{failed: true}` (the app failed). */
  finish(rid: string, result: Readonly<Record<string, unknown>>): AskEnded | AskOutOfTurn;
  /** A question about this request the host socket could not read: an answer open on it stops as Ask stops on an error,
   * and a request with none is answered so here (`respond`), unless this server is answering it itself. */
  malformed(rid: string, respond: (status: number, body: unknown) => boolean): void;
  /** What this server answers when the app ends the request (its reply) before this server answered it: an answer
   * still open stops as Ask stops on an error, as one never begun is answered; null while this server answers it. */
  unanswered(rid: string): AskReply | null;
  /** Whether this server is answering the request itself, so nothing the app does or fails to do ends it. */
  answersItself(rid: string): boolean;
  /** How often an answer was taken from the app, by reason (never its content). */
  stopped(): Readonly<Record<string, number>>;
}

export interface KnowledgeAskBridgeDeps {
  /** Ask's steps once its body is read and the session begun (routes/bot-knowledge.ts askRequest, beginAnswer). */
  start(auth: RequestAuth, botId: string, body: unknown, signal: AbortSignal): { refused: AskReply } | { gone: true } | { request: AskRequest; session: AnswerSession };
  /** Ask's own pipeline on a session, here (answerOn). */
  answer(session: AnswerSession): Promise<AnswerOutcome | null>;
  /** What Ask sends for an outcome (askReply). */
  reply(outcome: AnswerOutcome, request: AskRequest): AskReply;
  /** What Ask sends for any other error (503). */
  failed: AskReply;
  /** Slice 4d2: the app ranks each answer itself (rankPermit, rankCheck) and `rank` is refused. */
  appRanks?: boolean;
  /** Told once the app is distrusted. */
  onDistrust?(): void;
}

const ENDED: AskEnded = { ended: true };
const SOURCE = z.object({ id: z.string(), name: z.string(), passage: z.number().int().positive(), quote: z.string().min(1) }).strict();
/** An answer as the pipeline returns it, before its sources are filled in: nothing a source shows comes from the app. */
const ANSWER = z.object({
  parts: z.array(z.object({ question: z.string(), source: SOURCE.nullable(), conflict: SOURCE.optional() }).strict()).min(1).max(8),
  status: z.enum(["answered", "partial", "none", "conflict"]),
}).strict();

/** The answer's one word for its parts, as the pipeline gives it. */
function statusOf(parts: readonly KnowledgeAnswerPart[]): KnowledgeAnswer["status"] {
  const answered = parts.filter(({ source }) => source).length;
  return parts.some(({ conflict }) => conflict) ? "conflict" : answered === parts.length ? "answered" : answered ? "partial" : "none";
}

/** Whether every row is finite numbers, so the app reads the ranking as given (JSON turns NaN and holes into null). */
function jsonRows(rows: unknown): boolean {
  if (rows === null) return true;
  if (!Array.isArray(rows)) return false;
  for (const row of rows as unknown[]) {
    if (!Array.isArray(row)) return false;
    for (let index = 0; index < row.length; index += 1) {
      const value: unknown = row[index];
      if (typeof value !== "number" || !Number.isFinite(value)) return false;
    }
  }
  return true;
}

/** What index.ts's error handler answers for an error a step of Ask threw: its status (a whole one from 100 to 599,
 * else 500) and its message. */
function thrownReply(error: unknown): AskReply {
  const status = (error as { status?: unknown } | null)?.status;
  const code = typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? status : 500;
  return { status: code, body: { error: error instanceof Error ? error.message : String(error) } };
}

const nothingHeld = () => heldSecretsGeneration() === "";
const heldIn = (text: string) => scrubHeldSecrets(text) !== text;
/** `check(text)`, or true when the check itself fails: a fault there only ever keeps a text back. */
const failingClosed = <Given extends unknown[]>(check: (...given: Given) => boolean) => (...given: Given) => {
  try {
    return check(...given);
  } catch {
    return true;
  }
};
/** A held secret in a model's reply or a part's question, as it is, folded, or (a reply) in a string it parses to. */
const heldInGivenReply = failingClosed(heldInReply);
const heldInGivenText = failingClosed((text: string) => heldInText(text));
const heldLeftInGivenReply = failingClosed(heldLeftInReply);
const heldLeftInGivenText = failingClosed(heldLeftInText);

/** `texts` as queries this server accepts, each masked by `mask`; null when one holds a held value, as it is, as masked
 * or folded. Security invariant (DECISIONS 36): the app's pipeline masks no held value, so it would send another query
 * than a masked one, and a value running across a join (`part (context)`) is in none of the texts a join is made of. */
function acceptedQueries(texts: readonly string[], mask = (text: string) => text): string[] | null {
  const accepted: string[] = [];
  for (const text of texts) {
    const masked = mask(text);
    if (masked.includes(HELD_SECRET_MASK) || heldInGivenText(text) || heldInGivenText(masked)) return null;
    accepted.push(masked);
  }
  return accepted;
}

/** The queries the pipeline ranks for `parts` (the question's, or a plan's requests), as masked: each part, and each
 * searched with its context; null as acceptedQueries. */
function partQueries(masking: Masking, parts: readonly string[]) {
  const questions = acceptedQueries(parts, masking.text);
  const joined = acceptedQueries(partRequests(parts).filter(({ priorQuestion }) => priorQuestion).map(({ query }) => query), masking.text);
  return questions && joined ? { questions, joined } : null;
}

/** Every string a value holds, at any depth. */
function textsOf(value: unknown, found: string[] = []): string[] {
  if (typeof value === "string") found.push(value);
  else if (Array.isArray(value)) for (const item of value) textsOf(item, found);
  else if (value && typeof value === "object") for (const item of Object.values(value)) textsOf(item, found);
  return found;
}

/** The held values `text` shows as it is: each run scrubHeldSecrets masks in it that masks whole on its own. None when
 * the text already shows the mask or the masked runs cannot be placed (which only ever explains less). */
function heldRuns(text: string): string[] {
  const scrubbed = scrubHeldSecrets(text);
  if (scrubbed === text || text.includes(HELD_SECRET_MASK)) return [];
  const pieces = scrubbed.split(HELD_SECRET_MASK);
  const first = pieces[0]!;
  const last = pieces.at(-1)!;
  if (!text.startsWith(first) || text.length < first.length + last.length || !text.endsWith(last)) return [];
  const runs: string[] = [];
  let at = first.length;
  for (const piece of pieces.slice(1, -1)) {
    const found = text.indexOf(piece, at + 1);
    if (found < 0) return [];
    runs.push(text.slice(at, found));
    at = found + piece.length;
  }
  runs.push(text.slice(at, text.length - last.length));
  return runs.filter((run) => run !== "" && scrubHeldSecrets(run) === HELD_SECRET_MASK);
}

/** A held secret in a prompt as written, folded, or in a string its JSON parses to. */
const heldInPrompt = (sent: string, prompt: KnowledgePrompt) => heldInGivenReply(sent) || textsOf(prompt).some(heldInGivenText);

/** Whether the scrubbers, turning `form` into `scrubbed`, changed nothing but occurrences of `swaps` (each a text and
 * what they make of it alone; longest first), each into just that. */
function maskedOnly(form: string, scrubbed: string, swaps: ReadonlyArray<readonly [string, string]>): boolean {
  let at = 0;
  let into = 0;
  while (at < form.length) {
    const swap = swaps.find(([from, to]) => form.startsWith(from, at) && scrubbed.startsWith(to, into));
    if (swap) {
      at += swap[0].length;
      into += swap[1].length;
    } else if (form[at++] !== scrubbed[into++]) {
      return false;
    }
  }
  return into === scrubbed.length;
}

/** What is left of a text once the held values that `own` texts show whole explain it, fold by fold (heldForms), so no
 * later fold joins what is left. Only an own text holding one counts, as it is or JSON-escaped (as a prompt's JSON line
 * shows it): nothing is left of a form only when each occurrence the scrubbers mask in it is such a text standing whole,
 * masked as it is alone, or a value one shows on its own (heldRuns; a piece of a passage). Else all of it is left.
 * Security invariant: a held value that only runs into an own text stays, and so does one that merely contains a value
 * an own text shows, where the scrubbers do not mask that value there (a one-time code beside a digit). */
function leftBeyond(own: readonly string[]): HeldLeft {
  /** Each fold's replacements, longest first, read once and only if asked; only forms holding a value are kept. */
  let swaps: Array<Array<[string, string]>> | undefined;
  const read = () => {
    const found: Array<Array<[string, string]>> = [];
    /** Keeps what `text` shows held, fold by fold; whether any fold holds a value. */
    const take = (text: string) => {
      let holds = false;
      heldForms(text).forEach((shown, fold) => {
        const scrubbed = scrubHeldSecrets(shown);
        if (scrubbed === shown) return;
        holds = true;
        (found[fold] ??= []).push([shown, scrubbed], ...heldRuns(shown).map((run): [string, string] => [run, HELD_SECRET_MASK]));
      });
      return holds;
    };
    for (const text of own) {
      const escaped = JSON.stringify(text).slice(1, -1);
      if (take(text) && escaped !== text) take(escaped);
    }
    for (const each of found) each?.sort(([a], [b]) => b.length - a.length);
    return found;
  };
  return (form, fold) => {
    const scrubbed = scrubHeldSecrets(form);
    // Only those it holds: every passage may show a value, and each position of the form is tried against these.
    const shown = ((swaps ??= read())[fold] ?? []).filter(([from]) => form.includes(from));
    return maskedOnly(form, scrubbed, shown) ? scrubbed : form;
  };
}

/** One answer the app is running on this server's session. */
interface Open {
  session: AnswerSession;
  request: AskRequest;
  masking: Masking;
  respond(status: number, body: unknown): boolean;
  /** The calls started and not yet settled, whatever the app was told: the lock waits for them. */
  running: Set<Promise<unknown>>;
  busy: boolean;
  calls: number;
  /** The outcome the first failure decided, as Ask answers that error; or what mapping it threw. */
  decided?: { outcome: AnswerOutcome | null } | { thrown: unknown };
  /** No more calls: finished, answered at the deadline, or its request ended. */
  finished: boolean;
  /** The time limit came: a call still running failed by it, though this server's own answer ended the request first. */
  timedOut: boolean;
  /** The passages this server prepared for the files in scope when the answer began, as ranking and the sources read
   * them: what the app was given to answer from, whatever is held since (a value held since is refused in them). */
  prepared: ReturnType<typeof searchablePassages>;
  /** Their quotes. */
  quotes?: ReadonlySet<string>;
  /** Their quotes by the hash the vector database stores each under. */
  ids?: ReadonlyMap<string, string>;
  /** Above what the pipeline sends over those passages (knowledgeCallLimits). */
  limits?: ReturnType<typeof knowledgeCallLimits>;
  /** What a prompt may show besides prepared passages, each as the pipeline writes it: the question and its parts as
   * masked (and those of a plan a model proposed), the plans proposed, the translations given, and the files' language
   * the answer was begun with. `joined`, a ranking's alone: those parts' queries with their context, masked, and each
   * translation with the first's of its reply. None held a held value when it was taken in (acceptedQueries). */
  shown: { questions: Set<string>; joined: Set<string>; plans: string[][]; translations: Set<string>; language: string | null };
  /** The quotes the model replies given to the app gave (answer.ts givenQuotes). */
  said: string[];
  /** Slice 4d2: the ranking the app was permitted and may still ask about: its texts, and the checks it has left. */
  ranking?: { queries: string[]; passages: string[]; checks: number };
  /** A check found a value held since in a ranking's texts. */
  rankHeld?: boolean;
  close(): void;
}

export function createKnowledgeAskBridge(deps: KnowledgeAskBridgeDeps): KnowledgeAskSources {
  /** By request id: null while begin decides, and once this server answers the request itself; else the answer. */
  const asks = new Map<string, Open | null>();
  const stops: Record<string, number> = {};
  // Security invariant: the pipeline never puts a held secret in a prompt (begin answers here when the question, a file
  // or a query written from the question holds one), nor is it given a reply holding one, so an app that sends one, or
  // whose model call returns one, is taken for compromised unless one of this answer's own texts shows it whole (a value
  // held since the answer began: heldStop). Nor does the pipeline rank a query of its own making, so an app that sends
  // one is taken for compromised, whatever it holds. From then on, for the life of this process, every Ask is answered
  // here and every call of an answer still open is refused: whether a guess was held is told once.
  let distrusted = false;
  const distrust = () => {
    if (distrusted) return;
    distrusted = true;
    deps.onDistrust?.();
    console.error("knowledge: the Python app asked for what its pipeline never does (a held secret, or a query of its own); this server answers every Ask itself from now on");
  };
  let heldEpoch = 0;
  let epochGeneration: string | null | undefined;
  /** Changes whenever the held secrets do, as heldSecretsGeneration does (and every time while a scrubber cannot say what
   * it holds); never shows them. */
  const currentHeldEpoch = () => {
    const generation = heldSecretsGeneration();
    if (generation === null || generation !== epochGeneration) heldEpoch += 1;
    epochGeneration = generation;
    return heldEpoch;
  };
  const outOfTurn = (refuse: 400 | 409, reason: string): AskOutOfTurn => ({ refuse, reason });
  /** Counted and logged by reason alone: never a question, a file or a reply. */
  const note = (reason: string) => {
    stops[reason] = (stops[reason] ?? 0) + 1;
    const here = reason === "held" || reason === "held-check" || reason === "distrusted" || reason === "busy";
    console.warn(`knowledge: a bridged answer was ${here ? "answered here" : "stopped"} (${reason})`);
  };
  /** Fixes the outcome as Ask answers `error` now, unless one is fixed, and answers the request with it at once, as
   * Ask answers when its answer fails; a mapping that throws is answered as index.ts answers what a route threw. */
  const decide = (state: Open, error: unknown) => {
    if (state.decided) return;
    let reply: AskReply | null;
    try {
      const outcome = state.session.finish({ error });
      state.decided = { outcome };
      reply = outcome ? deps.reply(outcome, state.request) : null;
    } catch (thrown) {
      state.decided = { thrown };
      reply = thrownReply(thrown);
    }
    if (reply) state.respond(reply.status, reply.body);
  };
  /** Takes the answer from the app for `reason`: the outcome is decided as Ask answers `error` (by default, 503) and
   * the app is told `told`. */
  const stop = <T>(state: Open, reason: string, told: T, error: unknown = new Error(reason)): T => {
    note(reason);
    decide(state, error);
    return told;
  };
  const opened = (rid: string): Open | AskOutOfTurn => {
    const state = asks.get(rid);
    if (!state) return outOfTurn(409, "no answer is open for this request");
    if (state.finished) return outOfTurn(409, "this request's answer is finished");
    if (state.decided) return outOfTurn(409, "this request's answer has failed");
    if (state.busy) return outOfTurn(409, "another call of this answer is running");
    return state;
  };
  /** One call of the answer, Ask's own, raced by its deadline; its first failure decides the outcome. */
  const run = async <T>(state: Open, call: () => Promise<T>): Promise<{ value: T } | AskFailure> => {
    if (++state.calls > ASK_CALLS_MAX) return stop(state, "calls", { failed: "failed" });
    state.busy = true;
    let pending: Promise<T>;
    try {
      pending = Promise.resolve(call());
    } catch (error) {
      pending = Promise.reject(error);
    }
    state.running.add(pending);
    const settled = () => { state.running.delete(pending); };
    pending.then(settled, settled);
    try {
      return { value: await untilAborted(pending, state.session.deadline) };
    } catch (error) {
      const failure: AskFailure = state.timedOut ? { failed: "timeout" } : state.session.failure(error);
      decide(state, error);
      return failure;
    } finally {
      state.busy = false;
    }
  };
  const preparedOf = (state: Open) => state.quotes ??= new Set(state.prepared.map(({ quote }) => quote));
  const idsOf = (state: Open) => state.ids ??= new Map(state.prepared.map(({ quote }) => [idFor(quote), quote]));
  /** What the pipeline may show a model of this answer but prepared passages (Open `shown`) before any reply, from the
   * session alone: `asked`, the queries of the question's own parts. */
  const shownAtBegin = ({ question, documents }: AnswerSession, masking: Masking, asked: NonNullable<ReturnType<typeof partQueries>>): Open["shown"] => {
    const superseded = supersededDocuments(documents, question);
    const searched = searchablePassages(documents.filter(({ id }) => !superseded.has(id)), masking);
    return {
      questions: new Set([masking.text(question), ...asked.questions]), joined: new Set(asked.joined), plans: [], translations: new Set(),
      language: translationLanguage(searched),
    };
  };
  /** Whether the pipeline could rank `query` for this answer, from what the app was shown alone: the question or a part
   * as masked, a part with its context, a translation given, or one with the first's of its reply as its context. */
  const ranks = ({ shown: { questions, joined, translations } }: Open, query: string) =>
    questions.has(query) || joined.has(query) || translations.has(query);
  /** Takes in what a reply proposes or translates, which the prompts and rankings after it may show; false, taking
   * nothing in, when a query this server would accept for it holds a held value. */
  const noteReply = (state: Open, prompt: KnowledgePrompt, reply: string) => {
    const { shown } = state;
    if (prompt.kind === "plan") {
      const requests = plannedRequests(reply);
      if (requests) {
        const asked = partQueries(state.masking, requests);
        if (!asked) return false;
        shown.plans.push(requests);
        for (const question of asked.questions) shown.questions.add(question);
        for (const query of asked.joined) shown.joined.add(query);
      }
    }
    if (prompt.kind === "translate") {
      const translations = givenTranslations(reply);
      if (translations) {
        // The pipeline joins only the translations of a reply with one for each query, each with the first's.
        const joined = translations.length === prompt.queries.length ? acceptedQueries(translations.map((translation) => `${translation} (${translations[0]})`)) : [];
        if (!joined) return false;
        for (const translation of translations) shown.translations.add(translation);
        for (const query of joined) shown.joined.add(query);
      }
    }
    state.said.push(...givenQuotes(reply));
    return true;
  };
  /** Why what `prompt` shows did not all come from this answer: a question, a context or a translation the session and the
   * replies given never held, a passage this server did not prepare, or a quote the pipeline would not cut from one;
   * null when all did. Security invariant: the app cuts no text of its own from a passage, so no piece of its choosing
   * (the digits of a longer number, a one-time code's) reaches the held secrets. */
  const unsourced = (state: Open, prompt: KnowledgePrompt): string | null => {
    const prepared = preparedOf(state);
    const { questions, plans, translations, language } = state.shown;
    const asked = (question: string, context?: string) => questions.has(question) && (context === undefined || questions.has(context));
    const translatedAs = (translation?: string) => translation === undefined || translations.has(translation);
    const quoted = (piece: string, within: readonly string[] = [...prepared]) => pipelineQuote(piece, within, state.said);
    const rowProblem = ({ question, context, translation, passages }: KnowledgePromptRow) => {
      if (!asked(question, context)) return "prompt-question";
      if (!translatedAs(translation)) return "prompt-translation";
      return passages.every((passage) => prepared.has(passage)) ? null : "prompt-passage";
    };
    switch (prompt.kind) {
      case "plan": return asked(prompt.question) ? null : "prompt-question";
      case "plan-check": {
        if (!asked(prompt.question)) return "prompt-question";
        const proposed = plans.some((plan) => plan.length === prompt.requests.length && plan.every((request, index) => request === prompt.requests[index]));
        return proposed ? null : "prompt-requests";
      }
      case "translate": {
        if (prompt.language !== language) return "prompt-language";
        return prompt.queries.every((query) => asked(query)) ? null : "prompt-question";
      }
      case "pair": {
        if (!asked(prompt.question, prompt.context)) return "prompt-question";
        return quoted(prompt.first) && quoted(prompt.second) ? null : "prompt-quote";
      }
      case "alone": {
        if (!asked(prompt.question, prompt.context)) return "prompt-question";
        if (!translatedAs(prompt.translation)) return "prompt-translation";
        // The passage a quote is checked in alone: prepared, or (after a batch) the quote itself.
        const within = prepared.has(prompt.passage) || prompt.passage === prompt.quote;
        return within && quoted(prompt.quote, prepared.has(prompt.passage) ? [prompt.passage] : undefined) ? null : "prompt-quote";
      }
      case "select": return rowProblem(prompt.row);
      case "select-check": return rowProblem(prompt.row) ?? (quoted(prompt.quote, prompt.row.passages) ? null : "prompt-quote");
      case "batch": return prompt.rows.map(rowProblem).find(Boolean) ?? null;
      case "batch-check": return prompt.rows.map((row) => rowProblem(row) ?? (row.quote === null || quoted(row.quote, row.passages) ? null : "prompt-quote")).find(Boolean) ?? null;
    }
  };
  /** This answer's own texts, every value a prompt may show (promptFor): the question and its parts as masked (and those
   * of a plan proposed), the passages as prepared when the answer began, and the translations given. */
  const ownTexts = (state: Open) => {
    const { questions, translations } = state.shown;
    const texts = new Set([state.session.question, ...questions, ...translations, ...state.prepared.map(({ quote }) => quote)]);
    texts.delete("");
    return [...texts];
  };
  /** Stops an answer that would send or give the app a held value. `held(left)` checks what it would send or give
   * again, counting only what `left` leaves of it. Security invariant (DECISIONS 36): the app is kept trusted only when
   * nothing held is left: each value is this answer's own (held since the answer began, since begin found the question
   * and files held none), one of its own texts showing it whole (leftBeyond), or was let go since the check found it.
   * Else it is distrusted for the life of this process, as for a value running from the pipeline's own instructions, or
   * from a guess, into an own text. */
  const heldStop = <T>(state: Open, reason: string, told: T, held: (left: HeldLeft) => boolean): T => {
    if (!held(leftBeyond(ownTexts(state)))) return stop(state, "held-since", told);
    distrust();
    return stop(state, reason, told);
  };
  const limitsOf = (state: Open) => state.limits ??= knowledgeCallLimits(state.prepared);
  /** The prompt this server sends for the app's `text`: the pipeline's own, written again by its builders from what
   * `text` shows once everything it shows came from this answer; or why there is none. No longer than any the pipeline
   * builds over these files and no longer run of unbroken text than they have (which also keeps reading it quick). */
  const promptFor = (state: Open, text: string): { prompt: KnowledgePrompt; sent: string } | { problem: string } => {
    const limits = limitsOf(state);
    if (text.length > limits.prompt) return { problem: "prompt-length" };
    if (longestRun(text) > limits.run) return { problem: "prompt-run" };
    const read = readKnowledgePrompt(text);
    if (!read) return { problem: "prompt-shape" };
    const problem = unsourced(state, read.prompt);
    if (problem) return { problem };
    const written = knowledgePromptText(read.prompt);
    return { prompt: read.prompt, sent: read.again ? knowledgePromptAgain(written) : written };
  };
  /** Why `queries` are not what the pipeline ranks for: more of them, or one longer or with a longer run, than it asks. */
  const queriesProblem = (state: Open, queries: readonly string[]): string | null => {
    const limits = limitsOf(state);
    if (queries.length > limits.queries || queries.some((query) => query.length > limits.query)) return "queries-length";
    return queries.some((query) => longestRun(query) > limits.run) ? "queries-run" : null;
  };
  /** Whether an answer de-identified would send `text` with identifiers left in it: what the data-protection guard
   * refuses for a hosted model (data-protection/guard.ts guardKnowledgeText), held here whatever the model is. */
  const unmaskedIn = (state: Open, text: string) => state.session.hosted && deidentify(text).text !== text;
  /** Refuses a call that would send identifiers, before it is made: decided as Ask decides the guard's refusal (422). */
  const unmasked = (state: Open) => {
    const refusal = new DataProtectionRefusal("unmasked-identifiers", "this agent's model", "knowledge-base");
    return stop(state, "unmasked", state.session.failure(refusal), refusal);
  };
  /** The app's answer checked against the question and the files as this server prepared them: the parsed answer, or
   * what is wrong. */
  const checked = (state: Open, given: unknown): KnowledgeAnswer | string => {
    const parsed = ANSWER.safeParse(given);
    if (!parsed.success) return "answer-shape";
    const answer = parsed.data as KnowledgeAnswer;
    const asked = answer.parts.map(({ question }) => question);
    if (!answerPartsPossible(state.session.question, state.session.documents, state.masking, asked)) return "answer-parts";
    if (asked.some(heldInGivenText)) return "answer-held";
    for (const part of answer.parts) {
      if (part.conflict && !part.source) return "answer-conflict";
      for (const source of [part.source, part.conflict]) {
        if (!source) continue;
        const document = state.session.documents.find(({ id }) => id === source.id);
        if (!document) return "answer-file";
        if (source.name !== document.name) return "answer-name";
        const passage = state.prepared.find(({ id, passage: at }) => id === document.id && at === source.passage);
        if (!passage) return "answer-passage";
        if (!passage.quote.includes(source.quote)) return "answer-quote";
        // The app's quote of this server's passage holds a value held since the answer began: never given anyone.
        if (heldIn(source.quote)) return "answer-held";
        // Nor one showing a held value only folded, nor one running into a held value: no longer in the passage as it is
        // prepared now, with what is held now masked (Slice 4b2b: as strict as checking the quote against that alone).
        if (!nothingHeld() && (heldInGivenText(source.quote) || !preparedNow(state, document, source))) return "answer-held";
        // Security invariant: cut as the pipeline cuts one (as in a prompt, `unsourced`), so the app shows nobody a
        // piece of its own choosing, such as a rule without its "not".
        if (!pipelineQuote(source.quote, [passage.quote], state.said)) return "answer-quote";
      }
    }
    return answer.status === statusOf(answer.parts) ? answer : "answer-status";
  };
  /** Whether `source` quotes its passage as this server prepares it now, with what is held now masked. */
  const preparedNow = (state: Open, document: AnswerSession["documents"][number], source: { passage: number; quote: string }) =>
    searchablePassages([document], state.masking).some(({ passage: at, quote }) => at === source.passage && quote.includes(source.quote));
  /** Whether the app could rebuild a held secret from the question and the files (the `answer` shadow's own check);
   * `until` as heldInRanking's. */
  const heldInLibrary = (session: AnswerSession, masking: Masking, until?: () => boolean) => {
    try {
      const superseded = supersededDocuments(session.documents, session.question);
      return heldInRanking(session.question, session.documents, masking, { searched: session.documents.filter(({ id }) => !superseded.has(id)), until });
    } catch {
      return true;
    }
  };
  /** Why begin answers the Ask here: the app is distrusted or has no room, the question or a file holds a held secret,
   * or checking them took longer than HELD_CHECK_MS (each file's verdict is kept, so a later begin goes on from there);
   * null when the app answers it. */
  const answeredHere = (session: AnswerSession, masking: Masking, busy: boolean) => {
    if (distrusted) return "distrusted";
    if (busy) return "busy";
    const started = performance.now();
    let overran = false;
    const until = () => (overran ||= performance.now() - started > HELD_CHECK_MS);
    if (!heldInLibrary(session, masking, until)) return null;
    return overran ? "held-check" : "held";
  };
  /** Ask's own answer on the session, here, and the request answered with it once it is known. */
  const answerHere = async (session: AnswerSession, request: AskRequest, respond: AskBeginRequest["respond"]) => {
    let reply: AskReply | null;
    try {
      const outcome = await deps.answer(session);
      reply = outcome ? deps.reply(outcome, request) : null;
    } catch (error) {
      reply = thrownReply(error);
    }
    if (reply) respond(reply.status, reply.body);
  };

  /** What a ranking the app asks for must pass, whichever side ranks it (`here`: this server): the answer's state and
   * the passages' texts, or what this server answers instead. */
  const rankable = (rid: string, queries: string[], named: AskPassages, here: boolean): { state: Open; passages: string[] } | AskFailure | AskOutOfTurn => {
    const state = opened(rid);
    if ("refuse" in state) return state;
    if (distrusted) return stop(state, "distrusted-call", { failed: "failed" });
    if (!state.session.rank) return stop(state, "no-ranking", outOfTurn(400, "this answer has no ranking"));
    state.ranking = undefined;
    const prepared = preparedOf(state);
    // Hashes are short: no more of them than there are passages, which no pool of the pipeline's passes.
    const passages = Array.isArray(named) ? named : named.ids.length > state.prepared.length ? [undefined] : named.ids.map((id) => idsOf(state).get(id));
    if (!passages.every((passage): passage is string => passage !== undefined && prepared.has(passage))) {
      return stop(state, "foreign-passage", outOfTurn(400, "a passage this server did not prepare"));
    }
    const problem = queriesProblem(state, queries);
    if (problem) return stop(state, problem, { failed: "failed" });
    // Security invariant (DECISIONS 36): nothing the app wrote is ranked. The pipeline ranks no other query, so an app
    // that sends one is distrusted, whether it holds a value or not; and this is checked before anything that reads
    // the held secrets (de-identifying does), so the refusal says nothing of them.
    if (!queries.every((query) => ranks(state, query))) {
      distrust();
      return stop(state, "foreign-query", { failed: "failed" });
    }
    if (here && deps.appRanks) return stop(state, "wrong-ranking", outOfTurn(400, "the app ranks this answer itself"));
    if (queries.some((query) => unmaskedIn(state, query))) return unmasked(state);
    // Each query is this server's own and held no held value when it was written, as no passage did: one holding a
    // value now was held since, and the app stays trusted.
    if (!nothingHeld() && (queries.some(heldInGivenText) || passages.some(heldIn))) return stop(state, "held-since", { failed: "failed" });
    return { state, passages };
  };
  /** Whether a value held since the answer began keeps these texts of a permitted ranking from being sent or stored: a
   * query holding one, folded too (as `rankable` reads queries), or what the session's `held` finds. A check that fails
   * keeps them. */
  const heldSinceInRanking = failingClosed((session: AnswerSession, queries: string[], passages: string[]) =>
    !nothingHeld() && (queries.some(heldInGivenText) || session.embedding!.held(queries, passages)));
  /** `ranking`'s two questions while the app ranks (Slice 4d2). */
  const appRanking: Required<Pick<KnowledgeAskSources, "rankPermit" | "rankCheck">> = {
    async rankPermit(rid, queries, named) {
      const checked = rankable(rid, queries, named, false);
      if (!("state" in checked)) return checked;
      const { state, passages } = checked;
      if (state.rankHeld) return stop(state, "held-since", { failed: "failed" });
      const ran = await run(state, async () => state.session.embedding!.permit());
      if (!("value" in ran)) return ran;
      state.ranking = { queries, passages, checks: Math.ceil((queries.length + passages.length) / BATCH_SIZE) + 1 };
      return { permit: true };
    },
    rankCheck(rid, queries, passages) {
      const state = opened(rid);
      if ("refuse" in state) return state;
      if (distrusted) return stop(state, "distrusted-call", { failed: "failed" });
      const { ranking } = state;
      if (!ranking) return outOfTurn(409, "no ranking of this answer is permitted");
      const placed = (places: number[], texts: string[]) => places.every((place) => Number.isInteger(place) && place >= 0 && place < texts.length);
      if (!placed(queries, ranking.queries) || !placed(passages, ranking.passages)) return stop(state, "malformed", outOfTurn(400, "no such query or passage"));
      if (ranking.checks <= 0) return stop(state, "calls", { failed: "failed" });
      ranking.checks -= 1;
      if (heldSinceInRanking(state.session, queries.map((place) => ranking.queries[place]!), passages.map((place) => ranking.passages[place]!))) {
        state.ranking = undefined;
        state.rankHeld = true;
        return { held: true };
      }
      return { send: true };
    },
  };

  return {
    ...(deps.appRanks ? appRanking : {}),
    async begin(rid, { auth, botId, body, signal, respond }, { busy = false } = {}) {
      if (asks.has(rid)) return outOfTurn(409, "this request's answer has begun already");
      if (signal.aborted) return ENDED;
      asks.set(rid, null);
      signal.addEventListener("abort", () => {
        const state = asks.get(rid);
        asks.delete(rid);
        state?.close();
      }, { once: true });
      let started: ReturnType<KnowledgeAskBridgeDeps["start"]>;
      try {
        started = deps.start(auth, botId, body, signal);
      } catch (error) {
        const reply = thrownReply(error);
        respond(reply.status, reply.body);
        return ENDED;
      }
      if ("refused" in started) respond(started.refused.status, started.refused.body);
      if (!("session" in started)) return ENDED;
      const { session, request } = started;
      const masking = session.hosted ? HOSTED_MASKING : LOCAL_MASKING;
      const here = answeredHere(session, masking, busy);
      // Nor does the app answer a question when a query its parts are joined or rejoined into holds a held value.
      const asked = here ? null : partQueries(masking, questionParts(session.question));
      if (!asked) {
        note(here ?? "held");
        // Answered here, and the request with it the moment the outcome is known; the app is told only that.
        void answerHere(session, request, respond);
        return ENDED;
      }
      let closed = false;
      const state: Open = {
        session, request, masking, respond, running: new Set(), busy: false, calls: 0, finished: false, timedOut: false, said: [],
        prepared: searchablePassages(session.documents, masking), shown: shownAtBegin(session, masking, asked),
        close() {
          if (closed) return;
          closed = true;
          state.finished = true;
          session.timeout.removeEventListener("abort", deadline);
          session.close(state.running.size ? Promise.allSettled(state.running) : undefined);
        },
      };
      /** The time limit: this server answers the request itself with Ask's 504, unless an outcome was decided (and
       * answered) before. */
      const deadline = () => {
        if (state.finished) return;
        state.finished = true;
        state.timedOut = true;
        decide(state, session.timeout.reason);
        state.close();
      };
      preparedOf(state);
      asks.set(rid, state);
      session.timeout.addEventListener("abort", deadline, { once: true });
      const embedding = deps.appRanks ? session.embedding : undefined;
      return { session: {
        question: session.question, documents: session.documents.map(({ id, name, passages }) => ({ id, name, passages })),
        hosted: session.hosted, individual: session.individual, ranking: session.rank !== undefined,
        library: request.documents.map(({ id }) => id), heldEpoch: currentHeldEpoch(),
        ...(embedding ? { embedding: { url: embedding.url, model: embedding.model, ...(embedding.keepAlive !== undefined ? { keepAlive: embedding.keepAlive } : {}) } } : {}),
      } };
    },

    async generate(rid, prompt) {
      const state = opened(rid);
      if ("refuse" in state) return state;
      if (distrusted) return stop(state, "distrusted-call", { failed: "failed" });
      // The pipeline asks the model only once its ranking is over.
      state.ranking = undefined;
      // Security invariant: the model is sent only what this server writes, every line of the pipeline's own and every
      // value from this answer (promptFor). The held secrets are consulted only for such a prompt, as it is, folded and
      // in the strings it parses to; a prompt or a reply holding one is refused as a failed call is, so an Ask tells the
      // app nothing about a guess set, and one this answer's own texts do not explain distrusts the app.
      const made = promptFor(state, prompt);
      if ("problem" in made) return stop(state, made.problem, { failed: "failed" });
      if (unmaskedIn(state, made.sent)) return unmasked(state);
      if (!nothingHeld() && heldInPrompt(made.sent, made.prompt)) {
        return heldStop(state, "held-text", { failed: "failed" }, (left) => heldLeftInGivenReply(made.sent, left) || textsOf(made.prompt).some((text) => heldLeftInGivenText(text, left)));
      }
      const ran = await run(state, () => state.session.generate(made.sent));
      if (!("value" in ran)) return ran;
      // The call is spent; a reply holding a held secret is never given to the app.
      if (heldInGivenReply(ran.value)) return heldStop(state, "held-reply", { failed: "failed" }, (left) => heldLeftInGivenReply(ran.value, left));
      // Nor one whose queries, once joined, hold one: it runs across the join, and the app, which wrote none of it, stays
      // trusted.
      if (!noteReply(state, made.prompt, ran.value)) return stop(state, "held-since", { failed: "failed" });
      return { reply: ran.value };
    },

    async cached(rid, ids) {
      const state = opened(rid);
      if ("refuse" in state) return state;
      if (distrusted) return stop(state, "distrusted-call", { failed: "failed" });
      const cached = state.session.rank?.cached;
      if (!cached) return stop(state, "no-ranking", outOfTurn(400, "this answer has no ranking"));
      const known = idsOf(state);
      if (ids.length > state.prepared.length || !ids.every((id) => known.has(id))) return stop(state, "foreign-passage", outOfTurn(400, "a passage this server did not prepare"));
      const passages = ids.map((id) => known.get(id)!);
      // As `rankable`: one holding a value held since the answer began stops the answer, so no hash of it as it is goes
      // anywhere, and no flag shows the app which passages hold it.
      if (!nothingHeld() && passages.some(heldIn)) return stop(state, "held-since", { failed: "failed" });
      const ran = await run(state, async () => cached(passages));
      return "value" in ran ? { cached: ran.value } : ran;
    },

    async rank(rid, queries, named) {
      const checked = rankable(rid, queries, named, true);
      if (!("state" in checked)) return checked;
      const { state, passages } = checked;
      const rank = state.session.rank!;
      const ran = await run(state, () => rank(queries, passages));
      if (!("value" in ran)) return ran;
      return jsonRows(ran.value) ? { output: ran.value } : stop(state, "rows", { failed: "failed" });
    },

    finish(rid, result) {
      const state = asks.get(rid);
      if (!state) return outOfTurn(409, "no answer is open for this request");
      if (state.finished) return outOfTurn(409, "this request's answer is finished");
      if (state.busy) return outOfTurn(409, "a call of this answer is still running");
      const keys = Object.keys(result);
      const given = keys.length !== 1 ? null : keys[0] === "answer" ? { answer: result.answer }
        : result.error === "invalid-reply" ? "invalid-reply" : result.failed === true ? "failed" : null;
      if (!given) return stop(state, "malformed", outOfTurn(400, "finish takes {answer}, {error: \"invalid-reply\"} or {failed: true}"));
      state.finished = true;
      try {
        if (distrusted && !state.decided) {
          note("distrusted-call");
          decide(state, new Error("distrusted"));
        }
        if (state.decided) return ENDED;
        let reply: AskReply | null;
        try {
          let outcome: AnswerOutcome | null;
          if (given === "invalid-reply") outcome = state.session.finish({ error: new InvalidKnowledgeReply() });
          else if (given === "failed") outcome = state.session.finish({ error: new Error("the Python app failed") });
          else {
            let answer: KnowledgeAnswer | string;
            try {
              answer = checked(state, given.answer);
            } catch {
              answer = "answer-check";
            }
            if (typeof answer === "string") note(answer);
            outcome = state.session.finish(typeof answer === "string" ? { error: new Error(answer) } : { answer });
          }
          reply = outcome ? deps.reply(outcome, state.request) : null;
        } catch (thrown) {
          reply = thrownReply(thrown);
        }
        if (reply) state.respond(reply.status, reply.body);
        return ENDED;
      } finally {
        state.close();
      }
    },

    malformed(rid, respond) {
      const state = asks.get(rid);
      if (state === null) return;
      if (!state) {
        if (respond(deps.failed.status, deps.failed.body)) note("malformed");
        return;
      }
      if (state.finished || state.decided) return;
      stop(state, "malformed", undefined);
    },

    answersItself: (rid) => asks.get(rid) === null,

    unanswered(rid) {
      const state = asks.get(rid);
      if (state === null) return null;
      if (!state) {
        note("unanswered");
        return deps.failed;
      }
      if (!state.finished && !state.decided) stop(state, "unanswered", undefined);
      state.close();
      return deps.failed;
    },

    stopped: () => ({ ...stops }),
  };
}
