import type { VectorRow, VectorStore } from "./vector-store.ts";

/** A vector store in memory, for tests that must not need a Milvus. It answers as Milvus does: nothing for a collection
 * never stored into, the inner product for the rest. */
export function createMemoryVectorStore(): VectorStore & { collections: Map<string, Map<string, VectorRow>> } {
  const collections = new Map<string, Map<string, VectorRow>>();
  return {
    collections,
    async has(collection, ids) {
      const rows = collections.get(collection);
      return ids.map((id) => rows?.has(id) === true);
    },
    async put(collection, rows) {
      const stored = collections.get(collection) ?? new Map<string, VectorRow>();
      const size = [...stored.values()][0]?.vector.length ?? rows[0]?.vector.length;
      for (const row of rows) {
        if (row.vector.length !== size) throw new Error("Vectors of different sizes");
        stored.set(row.id, row);
      }
      collections.set(collection, stored);
    },
    async similarities(collection, queries, ids) {
      const rows = collections.get(collection);
      return queries.map((query) => ids.map((id) => {
        const row = rows?.get(id);
        if (!row) return 0;
        let sum = 0;
        for (let index = 0; index < query.length; index++) sum += query[index]! * row.vector[index]!;
        return sum;
      }));
    },
    async remove(ids) {
      for (const rows of collections.values()) for (const id of ids) rows.delete(id);
    },
    async ping() {
      return true;
    },
  };
}
