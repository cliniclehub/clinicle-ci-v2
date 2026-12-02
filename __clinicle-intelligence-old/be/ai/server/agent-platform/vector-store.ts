// The vector database behind the Data Context Engine's two search indexes (the glossary index and the catalog search
// index): Milvus, over its REST API (v2). It holds vectors and the ids they point back to, and nothing else: no titles, no
// definitions, no values. What an id means is read from the platform database after a search, and what is true is read
// from the registry, so a row here that is stale, orphaned or from another workspace can make nothing happen.
//
// One collection per embedding model, so vectors of different sizes never mix. Every row carries its workspace, the
// collection is partitioned by it, and every search, listing and delete names one workspace in its filter: Milvus itself
// never ranks one workspace's rows for another.
//
// The Knowledge Base keeps its passage vectors in the same Milvus (knowledge-base/vector-store.ts), in collections of
// its own with a layout of its own: a passage there is one row for every library, here a row belongs to one workspace.
// Both read OMB_MILVUS_URL and OMB_MILVUS_TOKEN, and both start from the same default address.
import { createHash } from "node:crypto";

import { scrubHeldSecrets } from "../../shared/redact.ts";
import { DEFAULT_MILVUS_URL, eachIdSlice } from "../knowledge-base/vector-store.ts";

export { DEFAULT_MILVUS_URL };

export type VectorScope = "glossary" | "catalog";

export interface VectorRecord {
  /** The entry's id inside its workspace and scope: an index row's doc id, or the hash of a catalog text. */
  entry: string;
  workspaceId: string;
  scope: VectorScope;
  kind: string;
  /** The record of truth the vector points at: a registry definition, an example, a catalog text. */
  ref: string;
  /** The version of that record the text was taken from; 0 where the record has no versions. */
  version: number;
  /** Hash of the text the vector was computed from, so a hit for text that has since changed is recognised. */
  hash: string;
  vector: ArrayLike<number>;
}

export interface VectorHit { entry: string; score: number; kind: string; ref: string; version: number; hash: string }

export interface VectorQuery {
  workspaceId: string;
  scope: VectorScope;
  vector: ArrayLike<number>;
  limit: number;
  kinds?: readonly string[];
  /** Only these entries are scored. */
  entries?: readonly string[];
  /** Wait until every earlier write is visible, whoever made it. Slower; by default only this process's recent writes are waited for. */
  fresh?: boolean;
}

export interface VectorStore {
  readonly name: string;
  /** Stores or replaces rows, creating the collection (sized to the vectors) the first time. */
  upsert(collection: string, rows: readonly VectorRecord[]): Promise<void>;
  remove(collection: string, workspaceId: string, scope: VectorScope, entries: readonly string[]): Promise<void>;
  /** Everything one workspace holds in a scope. */
  clear(collection: string, workspaceId: string, scope: VectorScope): Promise<void>;
  /** The nearest rows of one workspace and scope, best first, by cosine similarity. Empty while the collection does not exist. */
  search(collection: string, query: VectorQuery): Promise<VectorHit[]>;
  /** What one workspace holds in a scope, for comparing with what it should hold. */
  list(collection: string, workspaceId: string, scope: VectorScope, limit?: number): Promise<Array<{ entry: string; hash: string; version: number }>>;
  /** Whether the database answers. Never throws. */
  ping(): Promise<{ ok: boolean; problem?: string }>;
  /** Removes those of `entries` the collection holds for this workspace and scope, and returns how many: it reads which
   * it holds first, so an entry it does not hold is never named to it (held-stored.ts). */
  removeExisting?(collection: string, workspaceId: string, scope: VectorScope, entries: readonly string[]): Promise<number>;
}

const COLLECTION = /^[A-Za-z_][A-Za-z0-9_]{0,254}$/u;
const WORKSPACE = /^[\w.:-]{1,80}$/u;
const KIND = /^[a-z_]{1,24}$/u;
const ENTRY_MAX = 200;
/** Ids per filter expression: the server refuses a very long `in [...]` list, so a big set is asked in slices. */
const SLICE = 200;
const UPSERT_ROWS = 100;
const CALL_TIMEOUT_MS = 15_000;
/**
 * A search asks Milvus for strong consistency (every earlier write is visible) only for this long after this process
 * wrote to the collection, so what was just stored is found and what was just removed is not. Otherwise it reads at
 * bounded staleness, which on a local Milvus measured about 2 ms against 200 to 600 ms: the strong read waits for the
 * cluster's clock. A bounded read can miss a vector written seconds ago elsewhere or still return one removed seconds
 * ago; neither can do harm, because a hit is only an id that the caller checks against its own database.
 */
const READ_YOUR_WRITES_MS = 6_000;
const MAX_DIMENSIONS = 4_096;

/** The collection of one embedding model: `<prefix>_<model>`. */
export function collectionFor(prefix: string, model: string): string {
  const slug = model.toLowerCase().replace(/[^a-z0-9]+/gu, "_").replace(/^_+|_+$/gu, "").slice(0, 120);
  return `${prefix}_${slug || "model"}`;
}

/** A row's primary key: unique across workspaces and scopes, and never built from text a person typed. */
export const vectorKey = (workspaceId: string, scope: VectorScope, entry: string) => createHash("sha256").update(`${workspaceId}\n${scope}\n${entry}`).digest("hex");

function checked(collection: string, workspaceId: string, scope: VectorScope) {
  if (!COLLECTION.test(collection)) throw new Error("Invalid collection name");
  if (!WORKSPACE.test(workspaceId)) throw new Error("Invalid workspace id");
  if (scope !== "glossary" && scope !== "catalog") throw new Error("Invalid scope");
}

function vectorOf(value: ArrayLike<number>): number[] {
  const vector = Array.from(value);
  if (!vector.length || vector.length > MAX_DIMENSIONS || !vector.every((number) => typeof number === "number" && Number.isFinite(number))) throw new Error("Invalid vector");
  return vector;
}

type Reply = { code?: number; message?: string; data?: unknown };

export function createMilvusVectorStore(options: { url?: string; token?: string; send?: typeof fetch; timeoutMs?: number } = {}): VectorStore {
  const base = new URL(options.url || DEFAULT_MILVUS_URL);
  const send = options.send ?? fetch;
  const timeoutMs = options.timeoutMs ?? CALL_TIMEOUT_MS;
  /** Collections known to exist and be loaded, so only the first use of one asks. */
  const ready = new Set<string>();
  /** When this process last wrote to each collection. */
  const wrote = new Map<string, number>();
  const written = (collection: string) => { wrote.set(collection, Date.now()); };

  async function call<T = unknown>(path: string, body: Record<string, unknown>): Promise<T> {
    let response: Response;
    try {
      response = await send(new URL(`/v2/vectordb/${path}`, base).href, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", ...(options.token ? { authorization: `Bearer ${options.token}` } : {}) },
        body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs), redirect: "error",
      });
    } catch (error) {
      throw new Error(`Milvus at ${base.host} did not answer (${error instanceof Error ? error.name : "error"})`);
    }
    const text = await response.text();
    let reply: Reply;
    try { reply = JSON.parse(text) as Reply; } catch { throw new Error(`Milvus answered ${response.status} with something that is not JSON`); }
    if (!response.ok || reply.code !== 0) throw new Error(`Milvus ${path}: ${scrubHeldSecrets(String(reply.message ?? `HTTP ${response.status}`)).slice(0, 200)}`);
    return reply.data as T;
  }

  async function exists(collection: string): Promise<boolean> {
    if (ready.has(collection)) return true;
    const { has } = await call<{ has?: boolean }>("collections/has", { collectionName: collection });
    if (has) ready.add(collection);
    return has === true;
  }

  async function create(collection: string, dimension: number): Promise<void> {
    if (await exists(collection)) return;
    const text = (fieldName: string, max: number, extra: Record<string, unknown> = {}) => ({ fieldName, dataType: "VarChar", elementTypeParams: { max_length: String(max) }, ...extra });
    try {
      // Strong consistency: a vector stored a moment ago is found by the next search, and a removed one is not.
      await call("collections/create", {
        collectionName: collection,
        params: { consistencyLevel: "Strong", partitionsNum: 16 },
        schema: {
          autoId: false, enableDynamicField: false,
          fields: [
            text("id", 64, { isPrimary: true }), text("workspace_id", 80, { isPartitionKey: true }), text("scope", 16), text("kind", 24),
            text("entry", ENTRY_MAX), text("ref", ENTRY_MAX), { fieldName: "version", dataType: "Int64" }, text("hash", 64),
            { fieldName: "vector", dataType: "FloatVector", elementTypeParams: { dim: String(dimension) } },
          ],
        },
        indexParams: [{ fieldName: "vector", indexName: "vector_idx", metricType: "COSINE", indexType: "AUTOINDEX" }],
      });
    } catch (error) {
      // Another request created it first.
      if (!(await exists(collection))) throw error;
    }
    await call("collections/load", { collectionName: collection });
    ready.add(collection);
  }

  const tenant = (workspaceId: string, scope: VectorScope) => `workspace_id == "${workspaceId}" and scope == "${scope}"`;
  const keys = (list: readonly string[]) => `id in [${list.map((key) => `"${key}"`).join(",")}]`;
  /** A collection dropped behind this process's back is forgotten, so the next call sees that it is gone. */
  async function guarded<T>(collection: string, run: () => Promise<T>): Promise<T> {
    try { return await run(); } catch (error) { ready.delete(collection); throw error; }
  }

  return {
    name: "milvus",
    async upsert(collection, rows) {
      if (!rows.length) return;
      const dimension = rows[0]!.vector.length;
      const data = rows.map((row) => {
        checked(collection, row.workspaceId, row.scope);
        if (!KIND.test(row.kind) || !row.entry || row.entry.length > ENTRY_MAX || row.ref.length > ENTRY_MAX || !/^[0-9a-f]{1,64}$/u.test(row.hash)) throw new Error("Invalid vector row");
        if (row.vector.length !== dimension) throw new Error("Vectors of different sizes");
        return { id: vectorKey(row.workspaceId, row.scope, row.entry), workspace_id: row.workspaceId, scope: row.scope, kind: row.kind, entry: row.entry, ref: row.ref,
          version: Math.max(0, Math.trunc(row.version)), hash: row.hash, vector: vectorOf(row.vector) };
      });
      await create(collection, dimension);
      written(collection);
      await guarded(collection, async () => { for (let at = 0; at < data.length; at += UPSERT_ROWS) await call("entities/upsert", { collectionName: collection, data: data.slice(at, at + UPSERT_ROWS) }); });
      written(collection);
    },

    async remove(collection, workspaceId, scope, entries) {
      checked(collection, workspaceId, scope);
      if (!entries.length || !(await exists(collection))) return;
      const all = entries.map((entry) => vectorKey(workspaceId, scope, entry));
      written(collection);
      await guarded(collection, async () => { for (let at = 0; at < all.length; at += SLICE) await call("entities/delete", { collectionName: collection, filter: `${tenant(workspaceId, scope)} and ${keys(all.slice(at, at + SLICE))}` }); });
    },

    async clear(collection, workspaceId, scope) {
      checked(collection, workspaceId, scope);
      if (!(await exists(collection))) return;
      written(collection);
      await guarded(collection, () => call("entities/delete", { collectionName: collection, filter: tenant(workspaceId, scope) }));
      written(collection);
    },

    async search(collection, query) {
      checked(collection, query.workspaceId, query.scope);
      if (query.kinds?.some((kind) => !KIND.test(kind))) throw new Error("Invalid kind");
      const limit = Math.min(Math.max(1, Math.trunc(query.limit)), 1_000);
      if (query.entries && !query.entries.length) return [];
      if (!(await exists(collection))) return [];
      const vector = vectorOf(query.vector);
      const kinds = query.kinds?.length ? ` and kind in [${query.kinds.map((kind) => `"${kind}"`).join(",")}]` : "";
      const slices: Array<string | null> = [];
      if (query.entries) { const all = query.entries.map((entry) => vectorKey(query.workspaceId, query.scope, entry)); for (let at = 0; at < all.length; at += SLICE) slices.push(keys(all.slice(at, at + SLICE))); }
      else slices.push(null);
      const consistencyLevel = query.fresh || Date.now() - (wrote.get(collection) ?? 0) < READ_YOUR_WRITES_MS ? "Strong" : "Bounded";
      const found = await guarded(collection, () => Promise.all(slices.map((slice) => call<Array<Record<string, unknown>>>("entities/search", {
        collectionName: collection, data: [vector], annsField: "vector", limit: slice ? Math.min(SLICE, limit) : limit, consistencyLevel,
        filter: `${tenant(query.workspaceId, query.scope)}${kinds}${slice ? ` and ${slice}` : ""}`, outputFields: ["entry", "kind", "ref", "version", "hash"],
      }))));
      return found.flat().flatMap((row): VectorHit[] => typeof row.entry === "string" && typeof row.distance === "number" && Number.isFinite(row.distance)
        ? [{ entry: row.entry, score: row.distance, kind: String(row.kind ?? ""), ref: String(row.ref ?? ""), version: Number(row.version ?? 0), hash: String(row.hash ?? "") }] : [])
        .sort((a, b) => b.score - a.score).slice(0, limit);
    },

    async list(collection, workspaceId, scope, limit = 10_000) {
      checked(collection, workspaceId, scope);
      if (!(await exists(collection))) return [];
      const rows = await guarded(collection, () => call<Array<Record<string, unknown>>>("entities/query", { collectionName: collection, filter: tenant(workspaceId, scope), outputFields: ["entry", "hash", "version"], limit: Math.min(limit, 16_000) }));
      return rows.flatMap((row) => typeof row.entry === "string" ? [{ entry: row.entry, hash: String(row.hash ?? ""), version: Number(row.version ?? 0) }] : []);
    },

    async removeExisting(collection, workspaceId, scope, entries) {
      checked(collection, workspaceId, scope);
      if (!entries.length || !(await exists(collection))) return 0;
      const wanted = new Set(entries);
      const found: string[] = [];
      await guarded(collection, () => eachIdSlice((prefix) => call<Array<Record<string, unknown>>>("entities/query", {
        collectionName: collection, filter: `${tenant(workspaceId, scope)} and id like "${prefix}%"`, outputFields: ["entry"], limit: SLICE * 5,
      }), SLICE * 5, async (rows) => { for (const { entry } of rows) if (typeof entry === "string" && wanted.has(entry)) found.push(entry); }));
      await this.remove(collection, workspaceId, scope, found);
      return found.length;
    },

    async ping() {
      try { await call("collections/list", {}); return { ok: true }; } catch (error) { return { ok: false, problem: error instanceof Error ? error.message : "Milvus did not answer" }; }
    },
  };
}

/** The server's vector store: Milvus at OMB_MILVUS_URL (OMB_MILVUS_TOKEN when it has a login). */
export function defaultVectorStore(env: Record<string, string | undefined> = process.env): VectorStore {
  return createMilvusVectorStore({ ...(env.OMB_MILVUS_URL ? { url: env.OMB_MILVUS_URL } : {}), ...(env.OMB_MILVUS_TOKEN ? { token: env.OMB_MILVUS_TOKEN } : {}) });
}
