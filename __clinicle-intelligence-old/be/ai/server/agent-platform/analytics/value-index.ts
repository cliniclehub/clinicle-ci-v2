// The catalog search index: every approved value, column and metric of a published catalog as a short text, with a vector
// from a local embedding model kept in Milvus (vector-store.ts) and a keyword score computed in-process. It finds what a word of a question
// probably refers to when the exact name, an approved alias and a near-miss spelling all fail: "admin" for the stored
// value Administrator, "kids" for Pediatrics. V1 planned this ("catalog embeddings fused with BM25", its roadmap item 7)
// and never built it; it resolved "administrators" only because a person had approved that word as an alias.
//
// What it is not: a source of truth. The published catalog stays the only authority, and Milvus holds only vectors and
// the hashes of the texts they were made from: no value, no column name, no description leaves this database. A match here
// is a candidate: similarity.ts decides whether to use it or ask, and a word only becomes a real alias when a person
// approves the suggestion. Nothing unapproved is indexed, and nothing is ever scored that the asking person and bot are
// not granted: the candidates are built from the catalogs the caller passes, which authorization has already cut down.
// Values exist in a catalog only for columns profiling may sample, so no personal value is embedded.
import { createHash } from "node:crypto";

import type { AnalyticsSettings } from "../../../shared/agent-platform.ts";
import { HELD_SECRET_MASK, heldSecretsGeneration, holdsHeldSecret, maskHeldAfter, readCut, scrubHeldSecrets } from "../../../shared/redact.ts";
import type { AliasSuggestion, CatalogEntryKind, CatalogIndexStatus } from "../../../shared/catalog-search.ts";
import type { Audit } from "../audit.ts";
import { writesHere, type PlatformDb } from "../db.ts";
import { PlatformError, principalLabel, type Principal } from "../principal.ts";
import type { SqlConnectors } from "../sql-connectors.ts";
import { sqlObjectKey } from "../sql-guard.ts";
import { loopbackChatUrl } from "./ollama.ts";
import { nameTokens } from "./profiling.ts";
import { heldWords } from "../held-spellings.ts";
import { normalize, stem, type Catalog } from "./resolver.ts";
import { collectionFor, type VectorStore } from "../vector-store.ts";

export const DEFAULT_CATALOG_EMBEDDING_MODEL = "qwen3-embedding:0.6b";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS catalog_vectors (
  workspace_id TEXT NOT NULL,
  model TEXT NOT NULL,
  text_hash TEXT NOT NULL,
  dims INTEGER NOT NULL,
  embedding BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, model, text_hash)
);
CREATE TABLE IF NOT EXISTS alias_suggestions (
  workspace_id TEXT NOT NULL,
  mapping_set_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('value', 'metric', 'column')),
  ref TEXT NOT NULL,
  phrase TEXT NOT NULL,
  label TEXT NOT NULL,
  score REAL,
  how TEXT NOT NULL,
  times_seen INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK (status IN ('suggested', 'approved', 'dismissed')),
  decided_by TEXT,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, mapping_set_id, kind, ref, phrase)
);
`;

export type IndexKind = CatalogEntryKind;
export type { AliasSuggestion } from "../../../shared/catalog-search.ts";

/** One searchable entry of a catalog. `text` is what is embedded and searched; `label` is what a person is shown. */
export interface IndexDoc {
  mappingSetId: string;
  kind: IndexKind;
  /** The value id, the metric id, or `object|column`. */
  ref: string;
  label: string;
  text: string;
  object: string;
  column?: string;
  /** The names this entry already answers to, for telling a spelling relative from an unrelated word. */
  names: string[];
}

export interface IndexHit {
  doc: IndexDoc;
  /** Cosine similarity to the phrase, or null when no embedding model answered. */
  vector: number | null;
  /** Keyword score (BM25) of the phrase against the entry's text. */
  keyword: number;
  /** How the two rankings place it together (reciprocal rank fusion); only for ordering. */
  fused: number;
}

export interface PhraseMatches {
  phrase: string;
  hits: IndexHit[];
  /** The gap between the best vector score and the best one for a different entry. */
  margin: number | null;
}

interface EmbeddingProfile {
  query: (phrase: string) => string;
  /** A hit at or above this, ahead of the next entry by `margin`, is the one clear meaning. Calibrated per model. */
  confident: number;
  margin: number;
  /** Below this a hit is not worth showing a person. */
  suggest: number;
}

/**
 * Thresholds measured on the clinic demo's values with qwen3-embedding:0.6b (see value-index.integration.test.ts): with
 * the instruction below, a right match scored 0.45 to 0.70 and led the next entry by 0.05 to 0.13 (admin, heart, kids,
 * eye, skin, "video call", قلب), while words that name nothing in the data (banana, revenue, teacher, manager) either
 * scored under 0.42 or led by under 0.04. Another model has no measured thresholds, so it only ever suggests.
 */
const PROFILES: Record<string, EmbeddingProfile> = {
  "qwen3-embedding": {
    query: (phrase) => `Instruct: Given a word from a business question, retrieve the stored value it refers to\nQuery: ${phrase}`,
    confident: 0.45, margin: 0.05, suggest: 0.42,
  },
};
const UNMEASURED: EmbeddingProfile = { query: (phrase) => phrase, confident: Number.POSITIVE_INFINITY, margin: 0, suggest: 0.6 };
export const profileFor = (model: string): EmbeddingProfile => PROFILES[model.split(":")[0]!] ?? UNMEASURED;

export const CATALOG_COLLECTION_PREFIX = "semantic_catalog";
const BATCH = 32;
/** Entries embedded while a question waits. A larger catalog is finished by `build`, which approval starts. */
const BUILD_WHILE_ASKING = 600;
const MAX_DOCS = 6_000;
const QUERY_TIMEOUT_MS = 6_000;
const BATCH_TIMEOUT_MS = 30_000;
const BACKOFF_MS = 30_000;
const CACHE_MAX = 12_000;
const RRF_K = 60;

const words = (name: string) => nameTokens(name).join(" ") || name;
const hashOf = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 40);
const tokens = (text: string) => normalize(text).split(" ").filter(Boolean).map(stem);
/** What each entry's text was made from, uncut and as written: the text before its 400-character cut, then every name it
 * was spelled from (an underscore is shown as a space, a column's name split into words). */
const SOURCES = new WeakMap<IndexDoc, string>();
const made = (doc: IndexDoc, ...source: string[]) => { SOURCES.set(doc, source.join("\n")); return doc; };
/** Whether an entry is made from a text the metadata agent cut where a held value's first part ends it (DECISIONS 108): a
 * value's canonical text (200; kept as stored, since SQL filters by it) or, in a catalog read as stored, a metric's name
 * (100, which the catalog read out masks). */
const cutHeld = (doc: IndexDoc) => doc.kind === "value" ? readCut(doc.label, 200) !== doc.label
  : doc.kind === "metric" && readCut(doc.label, 100, { trimmed: true }) !== doc.label;
/** Whether an entry is made from a value the server holds now (a saved password, a one-time code): as written, or in an
 * alias or synonym (every name but the first) that writes it lower-cased, as an approved suggestion does, or cut there. */
const heldDocs = () => {
  const spelled = heldWords();
  return (doc: IndexDoc) => holdsHeldSecret(SOURCES.get(doc) ?? doc.text) || doc.names.slice(1).some(spelled) || cutHeld(doc);
};
const heldTexts = (docs: readonly IndexDoc[]) => new Set(docs.filter(heldDocs()).map(({ text }) => text));

/** The searchable entries of one catalog: its values, its metrics, and the columns a question can group or filter by. */
export function catalogDocs(catalog: Catalog): IndexDoc[] {
  const { definition, mappingSetId } = catalog;
  const docs: IndexDoc[] = [];
  for (const value of definition.values ?? []) {
    const text = `${words(value.column)}: ${value.canonical.replace(/_/gu, " ")}${value.aliases.length ? ` (${value.aliases.slice(0, 8).join(", ")})` : ""}`;
    docs.push(made({
      mappingSetId, kind: "value", ref: value.id, label: value.canonical, object: value.object, column: value.column,
      names: [value.canonical, ...value.aliases],
      text: text.slice(0, 400),
    }, text, value.column, value.canonical, ...value.aliases));
  }
  for (const metric of definition.metrics ?? []) {
    const text = `metric: ${metric.name}. ${metric.description}${metric.synonyms?.length ? ` (${metric.synonyms.slice(0, 8).join(", ")})` : ""}`;
    docs.push(made({
      mappingSetId, kind: "metric", ref: metric.id, label: metric.name, object: metric.object, names: [metric.name, ...(metric.synonyms ?? [])],
      text: text.slice(0, 400),
    }, text, ...(metric.synonyms ?? [])));
  }
  for (const object of definition.objects) {
    for (const column of object.columns) {
      if (column.role === "identifier" || column.role === "text") continue;
      const text = `column: ${words(column.name)}. ${column.description}${column.synonyms?.length ? ` (${column.synonyms.slice(0, 8).join(", ")})` : ""}`;
      docs.push(made({
        mappingSetId, kind: "column", ref: `${sqlObjectKey(object.name)}|${column.name.toLowerCase()}`, label: column.name, object: object.name, column: column.name,
        names: [column.name, ...(column.synonyms ?? [])],
        text: text.slice(0, 400),
      }, text, column.name, ...(column.synonyms ?? [])));
    }
  }
  return docs.slice(0, MAX_DOCS);
}

/** Whether a phrase is a spelling relative of a name the entry already has: its beginning ("admin" for Administrator,
 * "cardio" for Cardiology) or a longer form of it. Meaning alone (kids, Pediatrics) is never a relative. */
export function spellingRelative(phrase: string, names: readonly string[]): boolean {
  const said = tokens(phrase);
  // A word beside a masked value is not the whole of what was said, so it is offered, never read as a value.
  if (said.length !== 1 || said[0]!.length < 4 || phrase.includes(HELD_SECRET_MASK)) return false;
  const word = said[0]!;
  return names.some((name) => tokens(name).some((other) => other.length >= 4 && other !== word && (other.startsWith(word) || word.startsWith(other))));
}

/** BM25 over the entries' texts, in-process: a catalog is a few hundred short texts, so no search server is needed. */
function keywordScores(phrase: string, docs: readonly IndexDoc[], docTokens: readonly string[][]): number[] {
  const query = [...new Set(tokens(phrase))];
  if (!query.length || !docs.length) return docs.map(() => 0);
  const average = docTokens.reduce((sum, list) => sum + list.length, 0) / docs.length || 1;
  return docTokens.map((list) => {
    let score = 0;
    for (const term of query) {
      const frequency = list.filter((token) => token === term).length;
      if (!frequency) continue;
      const containing = docTokens.filter((other) => other.includes(term)).length;
      const idf = Math.log(1 + (docs.length - containing + 0.5) / (containing + 0.5));
      score += idf * (frequency * 2.2) / (frequency + 1.2 * (0.25 + 0.75 * list.length / average));
    }
    return score;
  });
}

function unit(value: unknown): Float32Array {
  if (!Array.isArray(value) || !value.length || value.length > 4096 || !value.every((number) => typeof number === "number" && Number.isFinite(number))) throw new Error("Invalid embedding vector");
  const length = Math.sqrt(value.reduce((sum: number, number: number) => sum + number * number, 0));
  if (!length) throw new Error("Invalid embedding vector");
  return Float32Array.from(value as number[], (number) => number / length);
}

export type ValueIndex = ReturnType<typeof createValueIndex>;

export function createValueIndex(deps: {
  platform: PlatformDb; audit: Audit; sql: SqlConnectors; settings: { get(): AnalyticsSettings }; fetch?: typeof fetch; now?: () => number;
  /** Where the vectors are kept and compared (Milvus). Without it only keywords are searched. */
  vectors?: VectorStore;
  collectionPrefix?: string;
}) {
  const { platform, audit, sql } = deps;
  const now = deps.now ?? Date.now;
  const send = deps.fetch ?? fetch;
  const ws = platform.workspaceId;
  if (writesHere(platform)) platform.db.exec(SCHEMA);
  // `catalog_vectors` keeps each vector beside the hash of its text, so a text is embedded once and a lost collection is
  // refilled without the model. `synced` says whether Milvus has the row; searching is done there, never over this table.
  if (writesHere(platform) && !platform.all<{ name: string }>("PRAGMA table_info(catalog_vectors)").some(({ name }) => name === "synced")) platform.db.exec("ALTER TABLE catalog_vectors ADD COLUMN synced INTEGER NOT NULL DEFAULT 0");
  const store = deps.vectors;
  const prefix = deps.collectionPrefix ?? CATALOG_COLLECTION_PREFIX;
  const cache = new Map<string, Float32Array>();
  let unavailableUntil = 0;
  let lastProblem = "";

  /** The loopback `/api/embed` endpoint and model, or null when no embedding model is chosen or there is no vector database: keyword search still works. */
  function runtime(): { url: string; model: string } | null {
    const settings = deps.settings.get();
    const model = settings.embeddingModel?.trim();
    const chat = loopbackChatUrl(settings.ollamaUrl);
    return store && model && chat ? { url: new URL("/api/embed", chat).href, model } : null;
  }

  async function embed(target: { url: string; model: string }, inputs: string[], timeoutMs: number, signal?: AbortSignal): Promise<Float32Array[]> {
    const response = await send(target.url, {
      method: "POST", headers: { "content-type": "application/json" }, redirect: "error",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      // The callers leave out every text made from a held value (embedMissing, embedQueries); masked here too, at the point of sending.
      body: JSON.stringify({ model: target.model, input: inputs.map(scrubHeldSecrets), truncate: true }),
    });
    if (!response.ok) { await response.body?.cancel(); throw new Error(`The embedding model answered ${response.status}`); }
    const body = await response.json() as { embeddings?: unknown };
    if (!Array.isArray(body.embeddings) || body.embeddings.length !== inputs.length) throw new Error("The embedding model returned the wrong number of vectors");
    return body.embeddings.map(unit);
  }

  const cacheKey = (model: string, hash: string) => `${model}|${hash}`;
  function remember(key: string, vector: Float32Array) {
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
    cache.set(key, vector);
  }

  /** Vectors already stored for these texts. A text is stored once per model, so a new catalog version embeds only what changed. */
  function stored(model: string, hashes: readonly string[]): Map<string, Float32Array> {
    const found = new Map<string, Float32Array>();
    const missing: string[] = [];
    for (const hash of hashes) { const hit = cache.get(cacheKey(model, hash)); if (hit) found.set(hash, hit); else missing.push(hash); }
    for (let at = 0; at < missing.length; at += 400) {
      const part = missing.slice(at, at + 400);
      for (const row of platform.all<{ text_hash: string; embedding: Uint8Array }>(
        `SELECT text_hash, embedding FROM catalog_vectors WHERE workspace_id = ? AND model = ? AND text_hash IN (${part.map(() => "?").join(", ")})`, ws, model, ...part)) {
        const bytes = row.embedding;
        const vector = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
        found.set(row.text_hash, vector);
        remember(cacheKey(model, row.text_hash), vector);
      }
    }
    return found;
  }

  /** Embeds the entries' texts not yet stored, a batch at a time, and stores each batch as it arrives. Returns how many were added. */
  async function embedMissing(target: { url: string; model: string }, docs: readonly IndexDoc[], limit: number, signal?: AbortSignal): Promise<number> {
    /** The entries sharing each text: it is held when any of them is. */
    const sharing = new Map<string, IndexDoc[]>();
    for (const doc of docs) { const same = sharing.get(doc.text); if (same) same.push(doc); else sharing.set(doc.text, [doc]); }
    /** Whether a text is held, by what is held as this is called. */
    const heldNow = () => {
      const held = heldDocs();
      return (text: string) => sharing.get(text)!.some(held);
    };
    const unique = [...new Map([...sharing.keys()].map((text) => [hashOf(text), text])).entries()];
    const have = stored(target.model, unique.map(([hash]) => hash));
    const todo = unique.filter(([hash]) => !have.has(hash)).slice(0, limit);
    let added = 0;
    for (let at = 0; at < todo.length; at += BATCH) {
      // Security invariant: a value the server holds never leaves Node. The entries were read when the build or the question
      // began and this awaits batch after batch, so each batch leaves out, as it is sent, every text made from a value held
      // now (SOURCES: a cut or respelled text no longer shows it): such an entry is found by its words only. A vector is
      // stored under the hash of its text, so it is never one of a masked text. A text of a value held while its batch was
      // embedded is not stored either. With nothing held this sends and stores exactly what it did.
      const before = heldNow();
      const batch = todo.slice(at, at + BATCH).filter(([, text]) => !before(text));
      if (!batch.length) continue;
      const vectors = await embed(target, batch.map(([, text]) => text), BATCH_TIMEOUT_MS, signal);
      const held = heldNow();
      const kept = batch.flatMap((entry, index) => held(entry[1]) ? [] : [{ hash: entry[0], vector: vectors[index]! }]);
      platform.transaction(() => {
        for (const { hash, vector } of kept) {
          platform.run(`INSERT INTO catalog_vectors (workspace_id, model, text_hash, dims, embedding, created_at, synced) VALUES (?, ?, ?, ?, ?, ?, 0)
            ON CONFLICT(workspace_id, model, text_hash) DO UPDATE SET dims = excluded.dims, embedding = excluded.embedding, created_at = excluded.created_at, synced = 0
            WHERE catalog_vectors.workspace_id = :ws`,
            ws, target.model, hash, vector.length, new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength), now());
          remember(cacheKey(target.model, hash), vector);
        }
      });
      added += kept.length;
    }
    return added;
  }

  /** Vectors of the words questions used. The same leftover word recurs across questions, so it is embedded once. */
  const queryCache = new Map<string, Float32Array>();
  async function embedQueries(target: { url: string; model: string }, texts: readonly string[], signal?: AbortSignal): Promise<Array<Float32Array | null>> {
    // A phrase holding a held value is not embedded (search also drops the vector of one held while this awaited).
    const missing = [...new Set(texts)].filter((text) => !queryCache.has(cacheKey(target.model, text)) && !holdsHeldSecret(text));
    if (missing.length) {
      const vectors = await embed(target, missing, QUERY_TIMEOUT_MS, signal);
      missing.forEach((text, index) => {
        if (queryCache.size >= 1_000) queryCache.delete(queryCache.keys().next().value!);
        queryCache.set(cacheKey(target.model, text), vectors[index]!);
      });
    }
    return texts.map((text) => queryCache.get(cacheKey(target.model, text)) ?? null);
  }

  /** Writes to Milvus the vectors of these texts it does not have yet. A text is written once: `synced` remembers it. */
  async function push(model: string, hashes: readonly string[]): Promise<number> {
    let written = 0;
    for (let at = 0; at < hashes.length; at += 400) {
      const part = hashes.slice(at, at + 400);
      const rows = platform.all<{ text_hash: string; embedding: Uint8Array }>(
        `SELECT text_hash, embedding FROM catalog_vectors WHERE workspace_id = ? AND model = ? AND synced = 0 AND text_hash IN (${part.map(() => "?").join(", ")})`, ws, model, ...part);
      if (!rows.length) continue;
      await store!.upsert(collectionFor(prefix, model), rows.map(({ text_hash, embedding }) => ({
        entry: text_hash, workspaceId: ws, scope: "catalog" as const, kind: "catalog", ref: text_hash, version: 0, hash: text_hash,
        vector: new Float32Array(embedding.buffer.slice(embedding.byteOffset, embedding.byteOffset + embedding.byteLength)),
      })));
      platform.transaction(() => { for (const { text_hash } of rows) platform.run("UPDATE catalog_vectors SET synced = 1 WHERE workspace_id = ? AND model = ? AND text_hash = ?", ws, model, text_hash); });
      written += rows.length;
    }
    return written;
  }
  const syncedCount = (model: string, hashes: readonly string[]) => {
    let count = 0;
    for (let at = 0; at < hashes.length; at += 400) {
      const part = hashes.slice(at, at + 400);
      count += platform.get<{ n: number }>(`SELECT COUNT(*) AS n FROM catalog_vectors WHERE workspace_id = ? AND model = ? AND synced = 1 AND text_hash IN (${part.map(() => "?").join(", ")})`, ws, model, ...part)!.n;
    }
    return count;
  };

  /** Drops vectors no approved catalog uses any more, here and in Milvus, and those of an embedding model no longer chosen. */
  async function prune(): Promise<number> {
    const target = runtime();
    if (!target) return 0;
    const live = new Set(sql.listMappingSets().flatMap(({ id }) => { const catalog = approvedCatalog(id); return catalog ? catalogDocs(catalog).map(({ text }) => hashOf(text)) : []; }));
    const stale = platform.all<{ text_hash: string }>("SELECT text_hash FROM catalog_vectors WHERE workspace_id = ? AND model = ?", ws, target.model).filter(({ text_hash }) => !live.has(text_hash)).map(({ text_hash }) => text_hash);
    // Milvus first: a row is forgotten here only once it is gone there, so a failure leaves it to be pruned next time.
    if (stale.length) await store!.remove(collectionFor(prefix, target.model), ws, "catalog", stale);
    for (const hash of stale) { platform.run("DELETE FROM catalog_vectors WHERE workspace_id = ? AND model = ? AND text_hash = ?", ws, target.model, hash); cache.delete(cacheKey(target.model, hash)); }
    for (const { model } of platform.all<{ model: string }>("SELECT DISTINCT model FROM catalog_vectors WHERE workspace_id = ? AND model <> ?", ws, target.model)) {
      await store!.clear(collectionFor(prefix, model), ws, "catalog");
      platform.run("DELETE FROM catalog_vectors WHERE workspace_id = ? AND model = ?", ws, model);
    }
    return stale.length;
  }

  function approvedCatalog(mappingSetId: string, raw = false): Catalog | null {
    const set = sql.approvedMappingSet(mappingSetId, { raw });
    return set ? { mappingSetId: set.id, version: set.version, name: set.name, definition: set.definition } : null;
  }

  return {
    /** Whether vectors are in use, and why not when they are not. */
    status(mappingSetId?: string): CatalogIndexStatus {
      const target = runtime();
      const catalog = mappingSetId ? approvedCatalog(mappingSetId) : null;
      const docs = catalog ? catalogDocs(catalog) : null;
      return {
        model: target?.model ?? null, available: Boolean(target) && unavailableUntil <= now(),
        problem: target ? (unavailableUntil > now() ? lastProblem : null) : store ? "No embedding model is chosen, so only keywords are searched." : "No vector database is configured, so only keywords are searched.",
        entries: docs?.length ?? null, indexed: docs && target ? syncedCount(target.model, [...new Set(docs.map(({ text }) => hashOf(text)))]) : null,
        store: store?.name ?? null,
      };
    },
    /** Embeds every entry of a catalog's approved version. Called when a catalog is approved, and by an administrator. */
    async build(mappingSetId: string, actor: Principal | string, signal?: AbortSignal): Promise<{ entries: number; embedded: number; pruned: number; model: string }> {
      const target = runtime();
      if (!target) throw new PlatformError(409, "Choose an embedding model under Bot Builder → Data catalog first, for example qwen3-embedding:0.6b.");
      const catalog = approvedCatalog(mappingSetId);
      if (!catalog) throw new PlatformError(409, "Only an approved catalog is indexed.");
      const docs = catalogDocs(catalog);
      try {
        const embedded = await embedMissing(target, docs, MAX_DOCS, signal);
        // Not even the hash of a text made from a held value is written to Milvus (a short text's hash can be guessed back).
        const held = heldTexts(docs);
        const written = await push(target.model, [...new Set(docs.filter(({ text }) => !held.has(text)).map(({ text }) => hashOf(text)))]);
        // An approved version replaces the one before it: what only the old version used leaves the index.
        const pruned = await prune();
        unavailableUntil = 0;
        audit.record({ actor, action: "catalog.index", targetKind: "sql_mapping_set", targetId: mappingSetId, outcome: "allowed", detail: { version: catalog.version, entries: docs.length, embedded, written, pruned, model: target.model, store: store!.name } });
        return { entries: docs.length, embedded, pruned, model: target.model };
      } catch (error) {
        lastProblem = error instanceof Error ? scrubHeldSecrets(error.message).slice(0, 200) : "The embedding model or the vector database did not answer.";
        unavailableUntil = now() + BACKOFF_MS;
        audit.record({ actor, action: "catalog.index", targetKind: "sql_mapping_set", targetId: mappingSetId, outcome: "error", detail: { version: catalog.version, entries: docs.length, model: target.model, error: lastProblem } });
        throw new PlatformError(503, `The catalog could not be indexed: ${lastProblem}. Keyword search still works.`);
      }
    },
    prune,
    /** Deletes the stored vectors (here and in Milvus) of every entry of an approved catalog made from a text `holds`
     * says holds a held value, or from a value's canonical text or a metric's name cut at its first part (`cutHeld`):
     * they were stored before it was held (DECISIONS 107). The entries are then indexed as any entry holding a held value
     * is: by their words only while it is held, or a metric by its masked name. Milvus first, as `prune` does, so a
     * failure leaves them to the next try. The catalogs as stored: their vectors were made from that text, not from the
     * masked view (an entry's text is its first 400 characters, so no description's cut end, at 500 or more, is in one).
     * Returns how many vectors went. */
    async purgeHeld(holds: (text: string) => boolean): Promise<number> {
      const docs = sql.listMappingSets().flatMap(({ id }) => { const catalog = approvedCatalog(id, true); return catalog ? catalogDocs(catalog) : []; });
      const held = [...new Set(docs.filter((doc) => holds(SOURCES.get(doc) ?? doc.text) || cutHeld(doc)).map(({ text }) => hashOf(text)))];
      const stored: Array<{ model: string; text_hash: string }> = [];
      for (let at = 0; at < held.length; at += 400) {
        const part = held.slice(at, at + 400);
        stored.push(...platform.all<{ model: string; text_hash: string }>(`SELECT model, text_hash FROM catalog_vectors WHERE workspace_id = ? AND text_hash IN (${part.map(() => "?").join(", ")})`, ws, ...part));
      }
      const models = [...new Set(stored.map(({ model }) => model))];
      if (store) for (const model of models) await store.removeExisting?.(collectionFor(prefix, model), ws, "catalog", stored.filter((row) => row.model === model).map(({ text_hash }) => text_hash));
      platform.transaction(() => { for (const { model, text_hash } of stored) platform.run("DELETE FROM catalog_vectors WHERE workspace_id = ? AND model = ? AND text_hash = ?", ws, model, text_hash); });
      for (const { model, text_hash } of stored) cache.delete(cacheKey(model, text_hash));
      return stored.length;
    },
    /** Marks every vector of this workspace as not yet in Milvus, so the next build or question writes them again: after a collection was lost or rebuilt. */
    resync(): number { cache.clear(); return Number(platform.run("UPDATE catalog_vectors SET synced = 0 WHERE workspace_id = ?", ws).changes); },
    /**
     * What each phrase most likely refers to among the entries of `catalogs`, and only those: the caller passes the
     * catalogs this person and bot are granted, already cut to the views the bot may query, so an entry outside them is
     * never scored, ranked or returned. Keywords always run; vectors run when an embedding model is chosen and answers.
     */
    async search(phrases: readonly string[], catalogs: readonly Catalog[], signal?: AbortSignal): Promise<{ matches: PhraseMatches[]; vectors: "used" | "off" | "unavailable"; model: string | null }> {
      const docs = catalogs.flatMap(catalogDocs);
      // A phrase is masked before it is cut, so no part of a held value is left at the cut.
      const asked = [...new Set(phrases.map((phrase) => scrubHeldSecrets(phrase).trim().slice(0, 120)).filter(Boolean))].slice(0, 6);
      if (!docs.length || !asked.length) return { matches: [], vectors: "off", model: null };
      const docTokens = docs.map(({ text }) => tokens(text));
      const target = runtime();
      let vectors: "used" | "off" | "unavailable" = target ? "used" : "off";
      /** For each phrase, the similarity Milvus found for each entry's text, by the hash of that text. */
      let found: Array<Map<string, number>> = [];
      if (target && unavailableUntil > now()) vectors = "unavailable";
      else if (target) {
        try {
          await embedMissing(target, docs, BUILD_WHILE_ASKING, signal);
          // Security invariant: an entry made from a value held now goes neither to the model nor to Milvus, not even as its
          // hash: it is matched by its words only. A phrase is masked before it is embedded ("•••••• admin" may match
          // differently from the words as typed), and one that is nothing but held values is not embedded at all: a mask
          // alone would only be read as some value. Checked again after each await.
          const generation = heldSecretsGeneration();
          const held = heldTexts(docs);
          const hashes = [...new Set(docs.filter(({ text }) => !held.has(text)).map(({ text }) => hashOf(text)))];
          await push(target.model, hashes);
          // A phrase is made of lower-cased words, so one held since it was taken from the question is looked for so.
          const spelled = heldWords();
          const { query } = profileFor(target.model);
          const queries = asked.map((phrase) => {
            // Nor a masked phrase that a value ran into from the instruction: it reads as the mask alone.
            const masked = spelled(phrase) ? HELD_SECRET_MASK : maskHeldAfter(query(""), scrubHeldSecrets(phrase));
            return masked.split(HELD_SECRET_MASK).join("").trim() ? query(masked) : null;
          }).map((text) => text === null || holdsHeldSecret(text) ? null : text);
          const embedded = await embedQueries(target, queries.filter((text): text is string => text !== null), signal);
          let next = 0;
          const since = heldWords();
          const vectorOf = queries.map((text, at) => text === null ? null : holdsHeldSecret(text) || since(asked[at]!) ? (next++, null) : embedded[next++] ?? null);
          // Worked out again only if another value may have been held since: every entry is looked at.
          const still = generation !== null && heldSecretsGeneration() === generation ? held : heldTexts(docs);
          const searched = [...new Set(docs.filter(({ text }) => !still.has(text)).map(({ text }) => hashOf(text)))];
          // Milvus compares each phrase with these entries and no others: the ones this person and bot are granted.
          found = await Promise.all(vectorOf.map(async (vector) => !vector || !searched.length ? new Map<string, number>() : new Map((await store!.search(collectionFor(prefix, target.model),
            { workspaceId: ws, scope: "catalog", vector, entries: searched, limit: Math.min(searched.length, 1_000) })).map(({ entry, score }) => [entry, score]))));
        } catch (error) {
          // Said in the audit log once, then left alone for a while: a question never waits on a model or a database that is down.
          lastProblem = error instanceof Error ? scrubHeldSecrets(error.message).slice(0, 200) : "The embedding model or the vector database did not answer.";
          unavailableUntil = now() + BACKOFF_MS;
          vectors = "unavailable";
          audit.record({ actor: "system:catalog-index", action: "catalog.search", targetKind: "settings", targetId: "analytics", outcome: "error", detail: { model: target.model, error: lastProblem } });
        }
      }
      // A phrase writing a value held by now is not handed back: the planner shows it to the person and the bot.
      const spelled = heldWords();
      const matches = asked.map((phrase, at): PhraseMatches => {
        const keyword = keywordScores(phrase, docs, docTokens);
        const scores = vectors === "used" ? found[at] : undefined;
        const similarity = docs.map(({ text }) => scores?.get(hashOf(text)) ?? null);
        const rank = (scores: Array<number | null>) => {
          const order = scores.map((score, index) => ({ score, index })).filter(({ score }) => score !== null && score > 0).sort((a, b) => b.score! - a.score!);
          return new Map(order.map(({ index }, position) => [index, position + 1]));
        };
        const byVector = rank(similarity);
        const byKeyword = rank(keyword);
        const hits = docs.map((doc, index): IndexHit => ({
          doc, vector: similarity[index]!, keyword: keyword[index]!,
          fused: (byVector.has(index) ? 1 / (RRF_K + byVector.get(index)!) : 0) + (byKeyword.has(index) ? 1 / (RRF_K + byKeyword.get(index)!) : 0),
        })).filter(({ fused }) => fused > 0).sort((a, b) => b.fused - a.fused || (b.vector ?? 0) - (a.vector ?? 0)).slice(0, 8);
        const ordered = similarity.filter((score): score is number => score !== null).sort((a, b) => b - a);
        return { phrase: spelled(phrase) ? HELD_SECRET_MASK : phrase, hits, margin: ordered.length > 1 ? ordered[0]! - ordered[1]! : ordered.length === 1 ? ordered[0]! : null };
      });
      return { matches, vectors, model: target?.model ?? null };
    },

    /** A word a question used for an entry that has no such alias. Kept for an administrator to approve or dismiss: until
     * then it is a suggestion and resolves nothing on its own. */
    suggest(entry: { doc: IndexDoc; phrase: string; score: number | null; how: string }): void {
      const phrase = normalize(entry.phrase).slice(0, 60);
      // A long number is an identifier or a phone number, not a word for a value: never kept.
      // Nor a word that writes a held value.
      if (!phrase || /\d{4,}/u.test(phrase) || heldWords()(entry.phrase)) return;
      platform.run(`INSERT INTO alias_suggestions (workspace_id, mapping_set_id, kind, ref, phrase, label, score, how, status, first_at, last_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'suggested', ?, ?)
        ON CONFLICT(workspace_id, mapping_set_id, kind, ref, phrase) DO UPDATE SET times_seen = times_seen + 1, last_at = excluded.last_at, score = excluded.score, how = excluded.how
          WHERE alias_suggestions.workspace_id = :ws`,
      ws, entry.doc.mappingSetId, entry.doc.kind, entry.doc.ref, phrase, entry.doc.label.slice(0, 200), entry.score, entry.how, now(), now());
    },
    suggestions(status: AliasSuggestion["status"] = "suggested"): AliasSuggestion[] {
      return platform.all<{ mapping_set_id: string; kind: IndexKind; ref: string; phrase: string; label: string; score: number | null; how: string; times_seen: number; status: AliasSuggestion["status"]; decided_by: string | null; first_at: number; last_at: number }>(
        "SELECT * FROM alias_suggestions WHERE workspace_id = ? AND status = ? ORDER BY times_seen DESC, last_at DESC LIMIT 200", ws, status)
        // The label is the entry's name cut to 200 (a metric's was cut to 100 before): no held value's first part is
        // shown there (DECISIONS 108).
        .map((row) => ({ mappingSetId: row.mapping_set_id, kind: row.kind, ref: row.ref, phrase: row.phrase,
          label: row.kind === "metric" ? readCut(row.label, 100, { trimmed: true }) : readCut(row.label, 200), score: row.score, how: row.how,
          timesSeen: row.times_seen, status: row.status, decidedBy: row.decided_by, firstAt: row.first_at, lastAt: row.last_at }));
    },
    /**
     * An administrator's decision on a suggested word. Approving writes it into the catalog as an alias of the value, or a
     * synonym of the metric or column, in a new draft version: the catalog's own approval is still the step that makes it
     * resolve for everyone, exactly as for an alias typed by hand.
     */
    decideSuggestion(input: { mappingSetId: string; kind: IndexKind; ref: string; phrase: string }, approve: boolean, actor: Principal): { status: AliasSuggestion["status"]; draftVersion?: number } {
      const phrase = normalize(input.phrase).slice(0, 60);
      const row = platform.get<{ status: string }>("SELECT status FROM alias_suggestions WHERE workspace_id = ? AND mapping_set_id = ? AND kind = ? AND ref = ? AND phrase = ?", ws, input.mappingSetId, input.kind, input.ref, phrase);
      if (!row) throw new PlatformError(404, "No such suggestion.");
      const status = approve ? "approved" as const : "dismissed" as const;
      let draftVersion: number | undefined;
      platform.transaction(() => {
        if (approve) {
          const set = sql.mappingSet(input.mappingSetId, { raw: true });
          if (!set) throw new PlatformError(404, "That catalog no longer exists.");
          const add = (list: readonly string[] | undefined) => [...new Set([...(list ?? []), phrase])].slice(0, 30);
          const definition = {
            ...set.definition,
            ...(input.kind === "value" ? { values: (set.definition.values ?? []).map((value) => value.id === input.ref ? { ...value, aliases: add(value.aliases) } : value) } : {}),
            ...(input.kind === "metric" ? { metrics: (set.definition.metrics ?? []).map((metric) => metric.id === input.ref ? { ...metric, synonyms: add(metric.synonyms) } : metric) } : {}),
            ...(input.kind === "column" ? { objects: set.definition.objects.map((object) => ({ ...object, columns: object.columns.map((column) =>
              `${sqlObjectKey(object.name)}|${column.name.toLowerCase()}` === input.ref ? { ...column, synonyms: add(column.synonyms) } : column) })) } : {}),
          };
          if (JSON.stringify(definition) === JSON.stringify(set.definition)) throw new PlatformError(409, "The catalog no longer has the entry this word was suggested for.");
          draftVersion = sql.saveMappingSet({ connectorId: set.connectorId, name: set.name, audience: set.audience, definition }, actor, set.id).version;
        }
        platform.run("UPDATE alias_suggestions SET status = ?, decided_by = ?, last_at = ? WHERE workspace_id = ? AND mapping_set_id = ? AND kind = ? AND ref = ? AND phrase = ?",
          status, principalLabel(actor), now(), ws, input.mappingSetId, input.kind, input.ref, phrase);
      });
      audit.record({ actor, action: approve ? "catalog.alias.approve" : "catalog.alias.dismiss", targetKind: "sql_mapping_set", targetId: input.mappingSetId, outcome: "allowed",
        detail: { kind: input.kind, ref: input.ref, ...(draftVersion ? { draftVersion } : {}) } });
      return { status, ...(draftVersion ? { draftVersion } : {}) };
    },
  };
}
