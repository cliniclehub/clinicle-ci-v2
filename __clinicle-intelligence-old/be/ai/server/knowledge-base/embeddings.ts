import { createHash } from "node:crypto";

import { heldSecretForms, heldSecretsGeneration, maskHeldAfter, scrubHeldSecrets } from "../../shared/redact.ts";
import { nobodyListening, ollamaOrigin } from "../drivers/ollama.ts";
import { heldCutPassages, heldInPreparedTexts } from "./held-cuts.ts";
import { collectionFor, defaultVectorStore, type VectorStore } from "./vector-store.ts";

export const DEFAULT_EMBEDDING_MODEL = "qwen3-embedding:0.6b";

/** What a model is sent: its fixed instruction followed by the caller's text, never anything after it (heldInInput). */
interface EmbeddingProfile {
  query(question: string): string;
  passage(text: string): string;
  minimum: { latin: number; other: number };
}

const PROFILES: Record<string, EmbeddingProfile> = {
  "qwen3-embedding": {
    query: (question) => `Instruct: Given a user question, retrieve passages that answer it\nQuery: ${question}`,
    passage: (text) => text,
    minimum: { latin: 0.49, other: 0.49 },
  },
  "nomic-embed-text": {
    query: (question) => `search_query: ${question}`,
    passage: (text) => `search_document: ${text}`,
    minimum: { latin: 0.6, other: 0.75 },
  },
};

const UNKNOWN_PROFILE: EmbeddingProfile = { query: (question) => question, passage: (text) => text, minimum: { latin: 0.75, other: 0.75 } };

function profileFor(model: string): EmbeddingProfile {
  return PROFILES[model.split(":")[0]!] ?? UNKNOWN_PROFILE;
}

const DISTINCT_Z = 2.2;
const SMALL_POOL = 8;
const SMALL_POOL_MARGIN = 0.05;

/** Which similarities of one query's pool (`all`) stand out in it. The pool's mean and spread are read here, once: a
 * pool is every passage with a vector, however many. */
function distinctive(all: readonly number[], minimum: number): (similarity: number) => boolean {
  if (all.length < SMALL_POOL) return (similarity) => similarity >= minimum + SMALL_POOL_MARGIN;
  const mean = all.reduce((sum, value) => sum + value, 0) / all.length;
  const spread = Math.sqrt(all.reduce((sum, value) => sum + (value - mean) ** 2, 0) / all.length);
  return (similarity) => spread > 0 && (similarity - mean) / spread >= DISTINCT_Z;
}

function minimumFor(profile: EmbeddingProfile, question: string): number {
  return /[^\p{Script=Latin}\p{N}\p{P}\p{S}\s]/u.test(question) ? profile.minimum.other : profile.minimum.latin;
}
/** At most this many passages are prepared in the background in one go. */
const PREPARE_MAX = 3584;
export const RANKED_PASSAGE_MAX = 96;
export const BATCH_SIZE = 24;
/** A passage's id in the vector database: the SHA-256 of its text. The collection is the embedding model's own. */
export const idFor = (passage: string) => createHash("sha256").update(passage).digest("hex");
const unavailableUntil = new Map<string, number>();
/** Whether a text holds a value the server holds now (a saved password, a one-time code). */
const heldIn = (text: string) => scrubHeldSecrets(text) !== text;
/** Whether `wrap(text)` would send a held value with a character of `text` in it: one in the text, or one that the
 * model's instruction and the text make together. Security invariant: a value found only inside the instruction is not
 * the caller's (it is constant, public code), so it stops nothing. Where the instruction holds such a value, each of its
 * endings is read with the text, as masking that value first would hide a longer one that overlaps it and runs on into
 * the text; and each form held is looked for where it starts in the instruction and ends in the text, as the mask of a
 * value inside the instruction by a scrubber that masks on its own (shared/redact.ts) hides another's that runs on into
 * the text (C4). Also true for a masked text a value from the instruction ran into before masking (maskHeldAfter).
 * Fails closed then while a scrubber cannot list what it masks. */
function heldInInput(wrap: (text: string) => string, text: string): boolean {
  const instruction = wrap("");
  if (maskHeldAfter(instruction, text) !== text) return true;
  if (!heldIn(instruction)) return heldIn(wrap(text));
  if (Array.from(instruction, (_, start) => instruction.slice(start)).some((ending) => scrubHeldSecrets(ending + text) !== scrubHeldSecrets(ending) + text)) return true;
  const forms = heldSecretForms();
  if (forms === null) return true;
  const input = wrap(text);
  return forms.some((form) => {
    const at = input.indexOf(form, Math.max(0, instruction.length - form.length + 1));
    return at !== -1 && at < instruction.length;
  });
}
/** A ranking stopped because a value was held after its texts were given: it sends and stores nothing more. */
class HeldSince extends Error {}
/** What ollamaKnowledgeRanking checks before it sends a batch, and before it stores: whether one of these queries or
 * passages, as the model is sent it, holds a held value (heldInInput). Asked of this server while the Python app ranks
 * (Slice 4d2). */
export function heldInRankInputs(model: string, queries: readonly string[], passages: readonly string[]): boolean {
  const profile = profileFor(model);
  return queries.some((query) => heldInInput(profile.query, query)) || passages.some((passage) => heldInInput(profile.passage, passage));
}

/** One batch of the texts still to prepare, from `index`, as it is to be sent now: a text a value held since runs into
 * from a neighbour left out (heldCut), the rest masked. `masked`: those masking changed. */
function maskedBatch(missing: readonly string[], index: number, heldCut: () => ReadonlySet<string>) {
  const sending = heldCut();
  const given = missing.slice(index, index + BATCH_SIZE).filter((text) => !sending.has(text));
  const batch = given.map(scrubHeldSecrets);
  return { given, batch, masked: new Set(batch.filter((text, offset) => text !== given[offset])) };
}
/** The places in a batch the model may be sent: the texts that make no held value with its instruction. */
const sendable = (profile: EmbeddingProfile, batch: readonly string[]) => batch.flatMap((text, at) => (heldInInput(profile.passage, text) ? [] : [at]));
/** Of the texts sent (`sent`, their places in the batch), those to store once their vectors are in, checked again as the
 * held secrets are then: `offset` is the text's place among those sent. */
function rowsToStore(profile: EmbeddingProfile, { given, batch, masked }: ReturnType<typeof maskedBatch>, sent: readonly number[], heldCut: () => ReadonlySet<string>, kept: Set<string>): Array<{ offset: number; id: string; text: string }> {
  const cut = heldCut();
  return sent.flatMap((at, offset) => {
    const text = batch[at]!;
    const id = idFor(text);
    if ((masked.has(text) && kept.has(id)) || heldInInput(profile.passage, text) || cut.has(given[at]!)) return [];
    kept.add(id);
    return [{ offset, id, text }];
  });
}

/** prepareKnowledgeVectors a step at a time, for the Python app, which asks the vector database and the embedding model
 * itself (Slice 4d2). What is sent and stored is decided here, by the same steps, a batch at a time: a batch's texts are
 * given out only as that batch is sent. Security invariant: a text `withhold` refuses is never given out. */
export function knowledgePreparation(passages: readonly string[], model: string, heldCut: () => ReadonlySet<string>, withhold: (text: string) => boolean) {
  const profile = profileFor(model);
  const unique = [...new Set(passages)];
  const kept = new Set<string>();
  let missing: string[] = [];
  let index = 0;
  let last: { batch: ReturnType<typeof maskedBatch>; sent: number[] } | undefined;
  return {
    /** Every distinct text's id, in order. */
    ids: unique.map(idFor),
    /** `known`: which of `ids` the vector database has already. */
    known(known: readonly boolean[]): void {
      missing = unique.filter((_, at) => !known[at]).slice(0, PREPARE_MAX);
    },
    /** The next batch's texts to embed, as they are sent now; null once none is left. */
    next(): string[] | null {
      last = undefined;
      while (index < missing.length) {
        const batch = maskedBatch(missing, index, heldCut);
        index += BATCH_SIZE;
        const sent = sendable(profile, batch.batch).filter((at) => !withhold(batch.batch[at]!));
        if (!sent.length) continue;
        last = { batch, sent };
        return sent.map((at) => batch.batch[at]!);
      }
      return null;
    },
    /** Of the texts next() gave last, once their vectors are in, the places of those to store. */
    store(): number[] {
      return last ? rowsToStore(profile, last.batch, last.sent, heldCut, kept).map(({ offset }) => offset) : [];
    },
  };
}

type VectorBatch = { embeddings?: unknown };
type Endpoint = { catalog?: unknown; url?: unknown };

export function loopbackEmbeddingUrl(config: unknown): string | undefined {
  if (!config || typeof config !== "object") return undefined;
  const { catalog, url } = config as Endpoint;
  if (catalog !== "ollama" || typeof url !== "string") return undefined;
  try {
    const endpoint = new URL(ollamaOrigin(url));
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
    if (!local || endpoint.protocol !== "http:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return undefined;
    if (endpoint.pathname !== "/") return undefined;
    return new URL("/api/embed", endpoint.origin).href;
  } catch {
    return undefined;
  }
}

function unitVector(value: unknown): Float32Array {
  if (!Array.isArray(value) || !value.length || value.length > 4096 ||
    !value.every((number) => typeof number === "number" && Number.isFinite(number))) throw new Error("Invalid embedding vector");
  const length = Math.sqrt(value.reduce((sum, number) => sum + number * number, 0));
  if (!length || !Number.isFinite(length)) throw new Error("Invalid embedding vector length");
  return Float32Array.from(value, (number) => number / length);
}

async function embedBatch(url: string, model: string, keepAlive: number | string | undefined, send: typeof fetch, inputs: string[], signal: AbortSignal): Promise<Float32Array[]> {
  const response = await send(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, input: inputs, truncate: false, ...(keepAlive !== undefined ? { keep_alive: keepAlive } : {}) }),
    signal,
    redirect: "error",
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("Local embeddings unavailable");
  }
  const { embeddings } = await response.json() as VectorBatch;
  if (!Array.isArray(embeddings) || embeddings.length !== inputs.length) throw new Error("Invalid embedding batch");
  return embeddings.map(unitVector);
}

/** Embeds a Knowledge Base's passages ahead of the questions, a batch at a time, so a question can be ranked by meaning
 * against every passage instead of only those that share a word with it. Passages already embedded are skipped, and
 * it stops at the first failure. Resolves with how many passages it embedded. Only for a loopback Ollama
 * (loopbackEmbeddingUrl). */
export async function prepareKnowledgeVectors(url: string, passages: string[], options: { model?: string; keepAlive?: number | string; send?: typeof fetch; batchTimeoutMs?: number; store?: VectorStore; heldCut?: () => ReadonlySet<string> } = {}): Promise<number> {
  const model = options.model ?? DEFAULT_EMBEDDING_MODEL;
  const profile = profileFor(model);
  const runtime = `${url}#${model}`;
  const store = options.store ?? defaultVectorStore();
  const collection = collectionFor(model);
  if ((unavailableUntil.get(runtime) ?? 0) > Date.now()) return 0;
  const generation = heldSecretsGeneration();
  /** The texts a value held since they were prepared runs into from a neighbour: masking each text alone would send
   * every piece of it. The caller's heldCutSinceTexts reads their files' passages as stored (a CSV's long cell, which
   * labelling parts); without one, the texts are read on from one into the next as given, and each as prepared
   * (heldInPreparedTexts: a value held since in another layout). */
  const heldCut = options.heldCut ?? (() => {
    const now = heldSecretsGeneration();
    return now !== null && now === generation ? new Set<string>() : new Set([...heldCutPassages(passages), ...heldInPreparedTexts(passages)].map((index) => passages[index]!));
  });
  const unique = [...new Set(passages)];
  let missing: string[];
  try {
    const known = await store.has(collection, unique.map(idFor));
    missing = unique.filter((_, index) => !known[index]).slice(0, PREPARE_MAX);
  } catch {
    return 0;
  }
  let embedded = 0;
  const kept = new Set<string>();
  for (let index = 0; index < missing.length; index += BATCH_SIZE) {
    // Security invariant: the texts were prepared when the run began and it awaits batch after batch, so a value held
    // since is still in them. Each batch is scrubbed as it is sent and its ids are those of the scrubbed text (what a
    // question's ranking embeds: answer.ts masks held values at send time too). A text that still makes a held value
    // with the model's instruction is not sent, and one that holds a value by the time its batch is embedded is not
    // stored (heldInInput). A text a value held since runs into from its neighbour (the chunker cut it there: heldCut) is
    // not sent, nor stored if that value was held while its batch was embedded. Texts that differ only by held values
    // are one text once masked, so one row; a text masking left alone is stored as often as it was given. With nothing
    // held this sends and stores exactly the prepared texts.
    const batch = maskedBatch(missing, index, heldCut);
    try {
      const sent = sendable(profile, batch.batch);
      if (!sent.length) continue;
      const vectors = await embedBatch(url, model, options.keepAlive, options.send ?? fetch, sent.map((at) => profile.passage(batch.batch[at]!)), AbortSignal.timeout(options.batchTimeoutMs ?? 30_000));
      const rows = rowsToStore(profile, batch, sent, heldCut, kept).map(({ offset, id, text }) => ({ id, vector: vectors[offset]!, text }));
      if (rows.length) await store.put(collection, rows);
      embedded += rows.length;
    } catch {
      break;
    }
  }
  return embedded;
}

/** Loads the embedding model with one tiny request whose vector is thrown away (the server's start-up warm-up). */
export async function warmEmbeddingModel(url: string, signal: AbortSignal, model = DEFAULT_EMBEDDING_MODEL, keepAlive?: number | string, send: typeof fetch = fetch): Promise<void> {
  const response = await send(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, input: ["Hi"], truncate: false, ...(keepAlive !== undefined ? { keep_alive: keepAlive } : {}) }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
    redirect: "error",
  });
  await response.body?.cancel();
  if (!response.ok) throw Object.assign(new Error(`Ollama refused to load ${model} (HTTP ${response.status})`), { status: response.status });
}

export type EmbeddingModelStatus = "ready" | "ollama-not-running" | "model-not-pulled" | "unreachable";

const STATUS_REUSE_MS = 5_000;
const statuses = new Map<string, { at: number; status: Promise<EmbeddingModelStatus> }>();

const sameModel = (pulled: string, wanted: string) => pulled === wanted || pulled === `${wanted}:latest` || `${pulled}:latest` === wanted;

/** Whether the Ollama behind an /api/embed address runs and has the embedding model, from its /api/tags (which lists
 * embedding models too). Answers are reused for a few seconds; never throws. */
export function embeddingModelStatus(url: string, model = DEFAULT_EMBEDDING_MODEL, send: typeof fetch = fetch, now = Date.now()): Promise<EmbeddingModelStatus> {
  const key = `${url}#${model}`;
  const known = statuses.get(key);
  if (known && now - known.at < STATUS_REUSE_MS) return known.status;
  const status = (async (): Promise<EmbeddingModelStatus> => {
    try {
      const response = await send(new URL("/api/tags", url).href, { redirect: "error", signal: AbortSignal.timeout(2_000) });
      if (!response.ok) {
        await response.body?.cancel();
        return "unreachable";
      }
      const { models } = await response.json() as { models?: unknown };
      const names = Array.isArray(models) ? models.flatMap((row) => {
        const { name, model: id } = (row && typeof row === "object" ? row : {}) as { name?: unknown; model?: unknown };
        return [name, id].filter((value): value is string => typeof value === "string");
      }) : [];
      return names.some((name) => sameModel(name, model)) ? "ready" : "model-not-pulled";
    } catch (error) {
      return nobodyListening(error) ? "ollama-not-running" : "unreachable";
    }
  })();
  if (statuses.size >= 16) statuses.delete(statuses.keys().next().value!);
  statuses.set(key, { at: now, status });
  return status;
}

/** `keepAlive`: Ollama's keep_alive for the embedding model, the same setting as the agent's chat model on that server.
 * The passages' vectors live in the vector database (`store`, Milvus by default), which also does the ranking.
 * `heldCut`: the caller's texts a value held since they were prepared runs into from a neighbour (answer.ts
 * heldCutSinceTexts), which no text alone shows. */
export function ollamaKnowledgeRanking(url: string, signal: AbortSignal, send: typeof fetch = fetch, timeoutMs = 8_000, model = DEFAULT_EMBEDDING_MODEL, keepAlive?: number | string, store: VectorStore = defaultVectorStore(), heldCut?: () => ReadonlySet<string>) {
  const profile = profileFor(model);
  const runtime = `${url}#${model}`;
  const collection = collectionFor(model);
  const missingVectors = (inputs: string[], callSignal: AbortSignal) => embedBatch(url, model, keepAlive, send, inputs, callSignal);
  /** A failure that was not the asker leaving: nothing is asked of this runtime for 30 seconds. */
  const failed = () => {
    if (signal.aborted) return;
    if (unavailableUntil.size >= 16) unavailableUntil.delete(unavailableUntil.keys().next().value!);
    unavailableUntil.set(runtime, Date.now() + 30_000);
  };

  // At most RANKED_PASSAGE_MAX passages are embedded during a question; passages embedded earlier (prepared in the
  // background, or by an earlier question) are already in the database and cost nothing to rank, however many there are.
  const rank = async (queries: string[], passages: string[], given?: readonly string[]): Promise<number[][] | null> => {
    if ((unavailableUntil.get(runtime) ?? 0) > Date.now()) return null;
    unavailableUntil.delete(runtime);
    // Built outside the try: a model whose name resolves to no usable profile throws to the caller, as it always has.
    const queryInputs = queries.map(profile.query);
    const ids = passages.map(idFor);
    const callSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    try {
      const known = await store.has(collection, ids, signal);
      const missing = passages.map((_, index) => index).filter((index) => !known[index]);
      if (missing.length > RANKED_PASSAGE_MAX) return null;
      callSignal.throwIfAborted();
      const requested = [
        ...queries.map((text, index) => ({ wrap: profile.query, text, input: queryInputs[index], before: undefined })),
        ...missing.map((index) => ({ wrap: profile.passage, text: passages[index]!, input: undefined, before: given?.[index] })),
      ];
      const vectors: Float32Array[] = [];
      // Security invariant: the callers mask held values when they rank (answer.ts heldSinceMasked) or refuse a text
      // holding one (the Ask bridge), but this awaits the database and batch after batch; a value held since is never
      // sent or stored: the ranking stops (null, as if unavailable, though it is not marked so) before the batch holding
      // it. A value is held here only where the caller's own text is part of it (heldInInput), or where it runs into a
      // passage from its neighbour (heldCut: the callers mask each text alone, as it was given, which cannot hide it).
      // heldCut names texts as the caller had them: a passage is matched as `given` (before the caller masked it), or as
      // given here, as it is or masked now.
      const cutNow = () => {
        const cut = heldCut?.();
        if (!cut?.size) return undefined;
        const named = new Set([...cut].flatMap((text) => [text, scrubHeldSecrets(text)]));
        return (text: string, before?: string) => named.has(text) || (before !== undefined && cut.has(before));
      };
      for (let index = 0; index < requested.length; index += BATCH_SIZE) {
        const batch = requested.slice(index, index + BATCH_SIZE);
        const cut = cutNow();
        if (batch.some(({ wrap, text, before }) => cut?.(text, before) || heldInInput(wrap, text))) throw new HeldSince();
        vectors.push(...await missingVectors(batch.map(({ wrap, text, input }) => input ?? wrap(text)), callSignal));
      }
      const dimensions = vectors[0]?.length;
      if (!dimensions || vectors.some((vector) => vector.length !== dimensions)) return null;
      const cut = cutNow();
      if (missing.some((index) => cut?.(passages[index]!, given?.[index]) || heldInInput(profile.passage, passages[index]!))) throw new HeldSince();
      if (missing.length) await store.put(collection, missing.map((index, offset) => ({ id: ids[index]!, vector: vectors[queries.length + offset]!, text: passages[index]! })), signal);
      const scored = await store.similarities(collection, vectors.slice(0, queries.length), ids, signal);
      return queries.map((question, index) => {
        const minimum = minimumFor(profile, question);
        const similarities = scored[index]!;
        const stands = distinctive(similarities, minimum);
        return similarities.map((similarity) => similarity >= minimum && stands(similarity) ? similarity : 0);
      });
    } catch (error) {
      if (!(error instanceof HeldSince)) failed();
      return null;
    }
  };
  return Object.assign(rank, {
    async cached(passages: string[]): Promise<boolean[]> {
      const none = () => passages.map(() => false);
      if ((unavailableUntil.get(runtime) ?? 0) > Date.now()) return none();
      try {
        return await store.has(collection, passages.map(idFor), signal);
      } catch {
        failed();
        return none();
      }
    },
  });
}

export interface KnowledgeRanking {
  /** `given`: the passages as the caller had them before masking them for this call (answer.ts heldSinceMasked). */
  (queries: string[], passages: string[], given?: readonly string[]): Promise<number[][] | null>;
  /** Which passages already have a vector in the database, so ranking them costs no embedding call. */
  cached?(passages: string[]): boolean[] | Promise<boolean[]>;
}
