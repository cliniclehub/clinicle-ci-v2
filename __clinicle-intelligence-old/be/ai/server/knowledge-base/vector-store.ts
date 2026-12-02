// The vector database behind the Knowledge Base: Milvus, over its REST API (v2). Nobody sets it up: a collection for an
// embedding model is created the first time that model's vectors are stored, and every passage is stored under the
// SHA-256 of its text, so a passage is embedded once however many libraries hold it.
import { heldInStoredRows } from "./held-cuts.ts";

/** Where Milvus is. The Docker Compose recipes run it beside the server and set this; a development machine runs
 * `docker run milvusdb/milvus` on its default port. */
export const DEFAULT_MILVUS_URL = "http://127.0.0.1:19530";

export interface VectorRow {
  /** Lower-case SHA-256 hex of the passage's text. */
  id: string;
  /** A unit vector. */
  vector: Float32Array;
  text: string;
}

/** `signal`: the asker's, where one is waiting: once it aborts, nothing more is asked of the database. */
export interface VectorStore {
  /** Which of these passages already have a vector in the collection (false for all while the collection does not exist). */
  has(collection: string, ids: readonly string[], signal?: AbortSignal): Promise<boolean[]>;
  /** Stores vectors, creating the collection (sized to the vectors) the first time. */
  put(collection: string, rows: readonly VectorRow[], signal?: AbortSignal): Promise<void>;
  /** The similarity (inner product of unit vectors, so cosine) of each query to each of these passages; 0 where a passage has no vector. */
  similarities(collection: string, queries: readonly Float32Array[], ids: readonly string[], signal?: AbortSignal): Promise<number[][]>;
  /** Whether the database answers. Never throws. */
  ping(): Promise<boolean>;
  /** Deletes these passages from every Knowledge Base collection (vector-removal.ts). Throws while the database is
   * down. */
  remove?(ids: readonly string[]): Promise<void>;
  /** Deletes, in every Knowledge Base collection, the passages whose stored text `held` says holds a held value, and
   * returns how many (held-stored.ts). Throws while the database is down. */
  removeHeld?(held: (text: string) => boolean): Promise<number>;
}

const ID = /^[0-9a-f]{64}$/;
const COLLECTION = /^[A-Za-z_][A-Za-z0-9_]{0,254}$/;
/** Ids per filter expression: a long `id in [...]` list is refused by the server, so a big pool is asked in slices. */
const SLICE = 200;
const UPSERT_ROWS = 100;
const TEXT_MAX = 65_000;
/** Rows a stored-text scan reads at a time: a passage's text is up to 64 KB. */
const SCAN_PAGE = 200;
const CALL_TIMEOUT_MS = 15_000;

/** The Milvus collection of one embedding model: the model's own name, so a different model never mixes vectors of another size. */
export function collectionFor(model: string): string {
  const slug = model.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 120);
  return `knowledge_${slug || "model"}`;
}

type Reply = { code?: number; message?: string; data?: unknown };

/** Every row of a collection, read a slice of primary keys (SHA-256 hex) at a time: `read(prefix)` gives at most
 * `page` rows whose id begins with `prefix`, and a slice that fills a page is read again as its 16 longer ones, so no
 * read reaches past Milvus's window (offset and limit at most 16,384) and a large collection is read in pieces. */
export async function eachIdSlice<Row>(read: (prefix: string) => Promise<Row[]>, page: number, each: (rows: Row[]) => Promise<void>): Promise<void> {
  const prefixes = [""];
  while (prefixes.length) {
    const prefix = prefixes.pop()!;
    const rows = await read(prefix);
    if (rows.length >= page && prefix.length < 64) prefixes.push(...Array.from("fedcba9876543210", (digit) => prefix + digit));
    else await each(rows);
  }
}

export function createMilvusVectorStore(options: { url?: string; token?: string; send?: typeof fetch; timeoutMs?: number } = {}): VectorStore {
  const send = options.send ?? fetch;
  const timeoutMs = options.timeoutMs ?? CALL_TIMEOUT_MS;
  /** Collections known to exist and be loaded, so only the first use of one asks. */
  const ready = new Set<string>();

  async function call<T = unknown>(path: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    // Read here, so an address that is not a URL fails the call, as an unreachable database does.
    const response = await send(new URL(`/v2/vectordb/${path}`, new URL(options.url ?? DEFAULT_MILVUS_URL)).href, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", ...(options.token ? { authorization: `Bearer ${options.token}` } : {}) },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
    const text = await response.text();
    let reply: Reply;
    try { reply = JSON.parse(text) as Reply; } catch { throw new Error(`Milvus answered ${response.status} with something that is not JSON`); }
    if (!response.ok || reply.code !== 0) {
      // The collection may be gone (dropped while this runs): the next use asks again.
      if (typeof body.collectionName === "string") ready.delete(body.collectionName);
      throw new Error(`Milvus ${path}: ${reply.message ?? `HTTP ${response.status}`}`);
    }
    return reply.data as T;
  }

  function check(collection: string, ids: readonly string[] = []) {
    if (!COLLECTION.test(collection)) throw new Error("Invalid collection name");
    if (!ids.every((id) => ID.test(id))) throw new Error("Invalid passage id");
  }
  const inList = (ids: readonly string[]) => `id in [${ids.map((id) => `"${id}"`).join(",")}]`;

  async function knowledgeCollections(): Promise<string[]> {
    const names = await call<unknown>("collections/list", {});
    return (Array.isArray(names) ? names : []).filter((name): name is string => typeof name === "string" && name.startsWith("knowledge_") && COLLECTION.test(name));
  }

  async function exists(collection: string, signal?: AbortSignal): Promise<boolean> {
    if (ready.has(collection)) return true;
    const { has } = await call<{ has?: boolean }>("collections/has", { collectionName: collection }, signal);
    if (has) ready.add(collection);
    return has === true;
  }

  /** `read`'s answer, or `none` where it failed because the collection is gone. */
  async function unlessGone<T>(collection: string, none: T, signal: AbortSignal | undefined, read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (error) {
      if (await exists(collection, signal).catch(() => true)) throw error;
      return none;
    }
  }

  async function create(collection: string, dimension: number, signal?: AbortSignal): Promise<void> {
    if (await exists(collection, signal)) return;
    try {
      // Strong consistency: a vector stored a moment ago is found by the next search. AUTOINDEX picks the index.
      await call("collections/create", {
        collectionName: collection,
        params: { consistencyLevel: "Strong" },
        schema: {
          autoId: false, enableDynamicField: false,
          fields: [
            { fieldName: "id", dataType: "VarChar", isPrimary: true, elementTypeParams: { max_length: "64" } },
            { fieldName: "vector", dataType: "FloatVector", elementTypeParams: { dim: String(dimension) } },
            { fieldName: "text", dataType: "VarChar", elementTypeParams: { max_length: "65535" } },
          ],
        },
        indexParams: [{ fieldName: "vector", indexName: "vector_idx", metricType: "IP", indexType: "AUTOINDEX" }],
      }, signal);
    } catch (error) {
      // Another request created it first.
      if (!(await exists(collection, signal))) throw error;
    }
    await call("collections/load", { collectionName: collection }, signal).catch(() => undefined);
    signal?.throwIfAborted();
    ready.add(collection);
  }

  return {
    async has(collection, ids, signal) {
      check(collection, ids);
      if (!ids.length || !(await exists(collection, signal))) return ids.map(() => false);
      return unlessGone(collection, ids.map(() => false), signal, async () => {
        const found = new Set<string>();
        for (let at = 0; at < ids.length; at += SLICE) {
          const slice = ids.slice(at, at + SLICE);
          const rows = await call<Array<{ id?: string }>>("entities/query", { collectionName: collection, filter: inList(slice), outputFields: ["id"], limit: slice.length }, signal);
          for (const row of rows) if (typeof row.id === "string") found.add(row.id);
        }
        return ids.map((id) => found.has(id));
      });
    },

    async put(collection, rows, signal) {
      check(collection, rows.map(({ id }) => id));
      if (!rows.length) return;
      const dimension = rows[0]!.vector.length;
      if (rows.some(({ vector }) => vector.length !== dimension)) throw new Error("Vectors of different sizes");
      await create(collection, dimension, signal);
      for (let at = 0; at < rows.length; at += UPSERT_ROWS) {
        const data = rows.slice(at, at + UPSERT_ROWS).map(({ id, vector, text }) => ({ id, vector: Array.from(vector), text: text.slice(0, TEXT_MAX) }));
        await call("entities/upsert", { collectionName: collection, data }, signal);
      }
    },

    async similarities(collection, queries, ids, signal) {
      check(collection, ids);
      const none = () => queries.map(() => ids.map(() => 0));
      if (!ids.length || !queries.length || !(await exists(collection, signal))) return none();
      return unlessGone(collection, none(), signal, async () => {
        const out = none();
        /** Every place of each id: a passage may be in the pool more than once. */
        const positions = new Map<string, number[]>();
        for (const [index, id] of ids.entries()) {
          const at = positions.get(id);
          if (at) at.push(index); else positions.set(id, [index]);
        }
        for (let at = 0; at < ids.length; at += SLICE) {
          const slice = ids.slice(at, at + SLICE);
          for (const [row, vector] of queries.entries()) {
            const hits = await call<Array<{ id?: string; distance?: number }>>("entities/search", {
              collectionName: collection, data: [Array.from(vector)], annsField: "vector", limit: slice.length,
              filter: inList(slice), outputFields: ["id"], searchParams: { metricType: "IP" },
            }, signal);
            for (const { id, distance } of hits) {
              if (typeof id !== "string" || typeof distance !== "number" || !Number.isFinite(distance)) continue;
              for (const index of positions.get(id) ?? []) out[row]![index] = distance;
            }
          }
        }
        return out;
      });
    },

    async remove(ids) {
      check("knowledge", ids);
      if (!ids.length) return;
      for (const collection of await knowledgeCollections()) {
        for (let at = 0; at < ids.length; at += SLICE) await call("entities/delete", { collectionName: collection, filter: inList(ids.slice(at, at + SLICE)) });
      }
    },

    async removeHeld(held) {
      let removed = 0;
      for (const collection of await knowledgeCollections()) {
        await eachIdSlice((prefix) => call<Array<{ id?: unknown; text?: unknown }>>("entities/query", { collectionName: collection, filter: `id like "${prefix}%"`, outputFields: ["id", "text"], limit: SCAN_PAGE }), SCAN_PAGE, async (rows) => {
          // Only ids read back from the collection are named, so no hash of a text it does not hold is ever sent.
          // Besides exact holders, a passage a fresh preparation leaves out: the chunker cut a value there (DECISIONS
          // 108), or it holds one in another layout or labelled across cells (CONTINUE C1).
          const texts = rows.map(({ text }) => typeof text === "string" ? text : "");
          const parted = heldInStoredRows(texts);
          const ids = rows.flatMap(({ id }, at) => typeof id === "string" && ID.test(id) && texts[at] && (held(texts[at]) || parted.has(at)) ? [id] : []);
          for (let at = 0; at < ids.length; at += SLICE) await call("entities/delete", { collectionName: collection, filter: inList(ids.slice(at, at + SLICE)) });
          removed += ids.length;
        });
      }
      return removed;
    },

    async ping() {
      try {
        await call("collections/list", {});
        return true;
      } catch {
        return false;
      }
    },
  };
}

let current: VectorStore | undefined;

/** The server's vector store: Milvus at OMB_MILVUS_URL (OMB_MILVUS_TOKEN when it has a login). */
export function defaultVectorStore(): VectorStore {
  current ??= createMilvusVectorStore({ url: process.env.OMB_MILVUS_URL || DEFAULT_MILVUS_URL, token: process.env.OMB_MILVUS_TOKEN || undefined });
  return current;
}

/** Replaces the server's vector store (tests). */
export function setDefaultVectorStore(store: VectorStore | undefined): void {
  current = store;
}
