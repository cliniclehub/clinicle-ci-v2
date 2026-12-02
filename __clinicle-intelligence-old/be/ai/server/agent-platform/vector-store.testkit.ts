// A vector store in memory with the contract of the Milvus one, for tests that must not need a database: the same
// workspace and scope filtering, the same cosine ranking, and switches for the failures the sync queue has to survive.
import type { VectorHit, VectorRecord, VectorStore } from "./vector-store.ts";

function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length) return 0;
  let dot = 0; let na = 0; let nb = 0;
  for (let index = 0; index < a.length; index++) { dot += a[index]! * b[index]!; na += a[index]! * a[index]!; nb += b[index]! * b[index]!; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

export function memoryVectorStore() {
  const collections = new Map<string, Map<string, VectorRecord>>();
  const key = (row: Pick<VectorRecord, "workspaceId" | "scope" | "entry">) => `${row.workspaceId}\n${row.scope}\n${row.entry}`;
  const calls = { upsert: 0, remove: 0, search: 0, clear: 0 };
  const state = { down: false, failUpserts: 0, calls, collections };
  const reach = () => { if (state.down) throw new Error("Milvus at test did not answer (TimeoutError)"); };
  const store: VectorStore & { state: typeof state; rows(collection?: string): VectorRecord[] } = {
    name: "memory", state,
    rows: (collection) => [...collections.entries()].filter(([name]) => !collection || name === collection).flatMap(([, rows]) => [...rows.values()]),
    async upsert(collection, rows) {
      reach(); calls.upsert++;
      if (state.failUpserts > 0) { state.failUpserts--; throw new Error("Milvus entities/upsert: injected failure"); }
      const held = collections.get(collection) ?? new Map<string, VectorRecord>();
      collections.set(collection, held);
      for (const row of rows) held.set(key(row), { ...row, vector: Array.from(row.vector) });
    },
    async remove(collection, workspaceId, scope, entries) {
      reach(); calls.remove++;
      for (const entry of entries) collections.get(collection)?.delete(key({ workspaceId, scope, entry }));
    },
    async clear(collection, workspaceId, scope) {
      reach(); calls.clear++;
      const held = collections.get(collection);
      for (const [id, row] of held ?? []) if (row.workspaceId === workspaceId && row.scope === scope) held!.delete(id);
    },
    async search(collection, query) {
      reach(); calls.search++;
      const wanted = query.entries ? new Set(query.entries) : null;
      return [...(collections.get(collection)?.values() ?? [])]
        .filter((row) => row.workspaceId === query.workspaceId && row.scope === query.scope && (!query.kinds?.length || query.kinds.includes(row.kind)) && (!wanted || wanted.has(row.entry)))
        .map((row): VectorHit => ({ entry: row.entry, score: cosine(query.vector, row.vector), kind: row.kind, ref: row.ref, version: row.version, hash: row.hash }))
        .sort((a, b) => b.score - a.score).slice(0, query.limit);
    },
    async removeExisting(collection, workspaceId, scope, entries) {
      reach(); calls.remove++;
      const held = collections.get(collection);
      const found = entries.filter((entry) => held?.has(key({ workspaceId, scope, entry })));
      for (const entry of found) held!.delete(key({ workspaceId, scope, entry }));
      return found.length;
    },
    async list(collection, workspaceId, scope) {
      reach();
      return [...(collections.get(collection)?.values() ?? [])].filter((row) => row.workspaceId === workspaceId && row.scope === scope).map(({ entry, hash, version }) => ({ entry, hash, version }));
    },
    async ping() { return state.down ? { ok: false, problem: "Milvus at test did not answer (TimeoutError)" } : { ok: true }; },
  };
  return store;
}
