import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { collectionFor, createMilvusVectorStore } from "./vector-store.ts";

const id = (n: number) => n.toString(16).padStart(64, "0");
const ok = (data: unknown = {}) => Response.json({ code: 0, data });

/** A Milvus that remembers which collections exist and answers the calls the store makes. */
function fakeMilvus() {
  const calls: Array<{ path: string; body: Record<string, any> }> = [];
  const collections = new Set<string>();
  const send = vi.fn<typeof fetch>(async (input, init) => {
    const path = new URL(String(input)).pathname.replace("/v2/vectordb/", "");
    const body = JSON.parse(String(init?.body));
    calls.push({ path, body });
    if (path === "collections/has") return ok({ has: collections.has(body.collectionName) });
    if (path === "collections/create") { collections.add(body.collectionName); return ok(); }
    if (path === "entities/query") return ok(body.filter.match(/[0-9a-f]{64}/g).slice(0, 1).map((one: string) => ({ id: one })));
    if (path === "entities/search") return ok(body.filter.match(/[0-9a-f]{64}/g).map((one: string) => ({ id: one, distance: 0.5 })));
    return ok();
  });
  return { calls, send, collections };
}

describe("Milvus vector store", () => {
  it("names a collection after the embedding model", () => {
    expect(collectionFor("qwen3-embedding:0.6b")).toBe("knowledge_qwen3_embedding_0_6b");
    expect(collectionFor("nomic-embed-text:latest")).toBe("knowledge_nomic_embed_text_latest");
  });

  it("creates the collection by itself, with the vectors' size, the first time it stores into it", async () => {
    const milvus = fakeMilvus();
    const store = createMilvusVectorStore({ url: "http://milvus:19530", send: milvus.send });
    await store.put("knowledge_m", [{ id: id(1), vector: new Float32Array([1, 0, 0]), text: "a" }]);
    const create = milvus.calls.find(({ path }) => path === "collections/create")!;
    expect(create.body.schema.fields.find((field: any) => field.fieldName === "vector").elementTypeParams.dim).toBe("3");
    expect(create.body.params.consistencyLevel).toBe("Strong");
    expect(milvus.calls.map(({ path }) => path)).toEqual(["collections/has", "collections/create", "collections/load", "entities/upsert"]);
    await store.put("knowledge_m", [{ id: id(2), vector: new Float32Array([0, 1, 0]), text: "b" }]);
    expect(milvus.calls.filter(({ path }) => path === "collections/create")).toHaveLength(1);
  });

  it("reports nothing stored while a collection does not exist, without creating one", async () => {
    const milvus = fakeMilvus();
    const store = createMilvusVectorStore({ send: milvus.send });
    expect(await store.has("knowledge_m", [id(1), id(2)])).toEqual([false, false]);
    expect(await store.similarities("knowledge_m", [new Float32Array([1])], [id(1)])).toEqual([[0]]);
    expect(milvus.calls.some(({ path }) => path === "collections/create")).toBe(false);
  });

  it("asks a long list of passages in slices and puts every similarity at its passage", async () => {
    const milvus = fakeMilvus();
    milvus.collections.add("knowledge_m");
    const store = createMilvusVectorStore({ send: milvus.send });
    const ids = Array.from({ length: 450 }, (_, index) => id(index + 1));
    const scores = await store.similarities("knowledge_m", [new Float32Array([1, 0])], ids);
    expect(scores[0]).toHaveLength(450);
    expect(scores[0]!.every((score) => score === 0.5)).toBe(true);
    expect(milvus.calls.filter(({ path }) => path === "entities/search")).toHaveLength(3);
  });

  it("refuses a collection name or passage id that is not what the store makes", async () => {
    const store = createMilvusVectorStore({ send: fakeMilvus().send });
    await expect(store.has("a; drop", [id(1)])).rejects.toThrow("collection");
    await expect(store.has("knowledge_m", ['x" or id != "'])).rejects.toThrow("passage id");
  });

  it("puts a passage repeated in the pool's similarity at every one of its places", async () => {
    const milvus = fakeMilvus();
    milvus.collections.add("knowledge_m");
    const store = createMilvusVectorStore({ send: milvus.send });
    // The repeat is both within one slice and across slices.
    const ids = [id(1), id(2), id(1), ...Array.from({ length: 200 }, (_, index) => id(index + 3)), id(1)];
    const [row] = await store.similarities("knowledge_m", [new Float32Array([1, 0])], ids);
    expect(row).toEqual(ids.map(() => 0.5));
  });

  it("fails each call, not its construction, on an address that is not a URL", async () => {
    const store = createMilvusVectorStore({ url: "not a url", send: fakeMilvus().send });
    await expect(store.has("knowledge_m", [id(1)])).rejects.toThrow("Invalid URL");
    expect(await store.ping()).toBe(false);
  });

  it("stops asking, and sends nothing more, once the caller's signal is aborted", async () => {
    const milvus = fakeMilvus();
    milvus.collections.add("knowledge_m");
    const gone = new AbortController();
    const signals: AbortSignal[] = [];
    const store = createMilvusVectorStore({ send: async (input, init) => {
      signals.push(init!.signal!);
      const reply = await milvus.send(input, init);
      if (String(input).endsWith("entities/query")) gone.abort(new Error("the asker left"));
      return reply;
    } });
    const ids = Array.from({ length: 450 }, (_, index) => id(index + 1));
    await expect(store.has("knowledge_m", ids, gone.signal)).rejects.toThrow("the asker left");
    expect(milvus.calls.map(({ path }) => path)).toEqual(["collections/has", "entities/query"]);
    // The request in flight is cut too, not only the ones after it.
    expect(signals.at(-1)!.aborted).toBe(true);
    await expect(store.similarities("knowledge_m", [new Float32Array([1])], ids, gone.signal)).rejects.toThrow("the asker left");
    await expect(store.put("knowledge_m", [{ id: id(1), vector: new Float32Array([1]), text: "a" }], gone.signal)).rejects.toThrow("the asker left");
    expect(milvus.calls).toHaveLength(2);
  });

  it("finds a collection dropped while it runs gone, and creates it again on the next store", async () => {
    const milvus = fakeMilvus();
    const store = createMilvusVectorStore({ send: async (input, init) => {
      const path = new URL(String(input)).pathname.replace("/v2/vectordb/", "");
      const body = JSON.parse(String(init?.body));
      if (path.startsWith("entities/") && !milvus.collections.has(body.collectionName)) return Response.json({ code: 100, message: "collection not found" });
      return milvus.send(input, init);
    } });
    const rows = [{ id: id(1), vector: new Float32Array([1, 0]), text: "a" }];
    for (const read of [() => store.has("knowledge_m", [id(1)]), () => store.similarities("knowledge_m", [rows[0]!.vector], [id(1)])]) {
      await store.put("knowledge_m", rows);
      expect(await store.has("knowledge_m", [id(1)])).toEqual([true]);
      milvus.collections.delete("knowledge_m");
      expect(await read()).toEqual(read.toString().includes("similarities") ? [[0]] : [false]);
    }
    // A failed store forgets it too: the next one creates it.
    await store.put("knowledge_m", rows);
    milvus.collections.delete("knowledge_m");
    await expect(store.put("knowledge_m", rows)).rejects.toThrow("collection not found");
    await store.put("knowledge_m", rows);
    expect(milvus.collections.has("knowledge_m")).toBe(true);
  });

  it("still fails a Milvus error about a collection that is there", async () => {
    const milvus = fakeMilvus();
    milvus.collections.add("knowledge_m");
    const store = createMilvusVectorStore({ send: async (input, init) => String(input).includes("entities/")
      ? Response.json({ code: 65535, message: "busy" }) : milvus.send(input, init) });
    await expect(store.has("knowledge_m", [id(1)])).rejects.toThrow("busy");
    await expect(store.similarities("knowledge_m", [new Float32Array([1])], [id(1)])).rejects.toThrow("busy");
  });

  it("deletes named passages from every Knowledge Base collection and no other, in slices", async () => {
    const calls: Array<{ path: string; body: Record<string, any> }> = [];
    const store = createMilvusVectorStore({ send: async (input, init) => {
      const path = new URL(String(input)).pathname.replace("/v2/vectordb/", "");
      calls.push({ path, body: JSON.parse(String(init?.body)) });
      return ok(path === "collections/list" ? ["knowledge_a", "semantic_catalog_a", "knowledge_b", "knowledge-bad"] : {});
    } });
    await store.remove!([]);
    expect(calls).toEqual([]);
    const ids = Array.from({ length: 201 }, (_, at) => id(at));
    await store.remove!(ids);
    const deleted = calls.filter(({ path }) => path === "entities/delete");
    expect(deleted.map(({ body }) => [body.collectionName, body.filter.match(/[0-9a-f]{64}/g).length]))
      .toEqual([["knowledge_a", 200], ["knowledge_a", 1], ["knowledge_b", 200], ["knowledge_b", 1]]);
    expect(deleted[1]!.body.filter).toBe(`id in ["${id(200)}"]`);
    await expect(store.remove!(['" or id like "%'])).rejects.toThrow("Invalid passage id");
  });

  it("turns a Milvus error or an unreachable server into a thrown error, and ping into false", async () => {
    const refused = createMilvusVectorStore({ send: async () => Response.json({ code: 1100, message: "nope" }, { status: 400 }) });
    await expect(refused.has("knowledge_m", [id(1)])).rejects.toThrow("nope");
    const down = createMilvusVectorStore({ send: async () => { throw new TypeError("fetch failed"); } });
    expect(await down.ping()).toBe(false);
  });
});

// Against a real Milvus: OMB_TEST_MILVUS_URL=http://127.0.0.1:19530. The test creates a collection named for this run,
// which must not exist before it starts, and drops that collection only: no other collection is touched.
describe.skipIf(!process.env.OMB_TEST_MILVUS_URL)("Milvus vector store, live", () => {
  const collection = `knowledge_it_${randomBytes(4).toString("hex")}_vector_store`;
  const milvus = async (path: string, body: unknown) => (await (await fetch(new URL(`/v2/vectordb/${path}`, process.env.OMB_TEST_MILVUS_URL), {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  })).json()) as { code?: number; data?: { has?: boolean } };
  let isNew = false;
  beforeAll(async () => {
    const before = await milvus("collections/has", { collectionName: collection });
    expect(before.code).toBe(0);
    expect(before.data?.has).toBe(false);
    isNew = true;
  });
  afterAll(async () => {
    if (!isNew) return;
    expect((await milvus("collections/drop", { collectionName: collection })).code).toBe(0);
    expect((await milvus("collections/has", { collectionName: collection })).data?.has).toBe(false);
  });

  it("creates its collection, stores vectors and ranks by inner product", async () => {
    const store = createMilvusVectorStore({ url: process.env.OMB_TEST_MILVUS_URL });
    const ids = [id(11), id(12), id(13)];
    expect(await store.has(collection, ids)).toEqual([false, false, false]);
    await store.put(collection, [
      { id: ids[0]!, vector: new Float32Array([1, 0, 0, 0]), text: "alpha" },
      { id: ids[1]!, vector: new Float32Array([0, 1, 0, 0]), text: "beta" },
      { id: ids[2]!, vector: Float32Array.from([0.7071, 0.7071, 0, 0]), text: "gamma" },
    ]);
    expect(await store.has(collection, ids)).toEqual([true, true, true]);
    const [row] = await store.similarities(collection, [new Float32Array([1, 0, 0, 0])], ids);
    expect(row![0]).toBeCloseTo(1, 3);
    expect(row![1]).toBeCloseTo(0, 3);
    expect(row![2]).toBeCloseTo(0.7071, 3);
    expect(await store.ping()).toBe(true);
  });
});
