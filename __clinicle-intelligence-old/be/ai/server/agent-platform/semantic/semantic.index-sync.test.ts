// The registry and the vector index kept in step: an approved definition is queued for Milvus, written by a pass, replaced
// when it is corrected and removed when it is withdrawn, and every way that can go wrong (Milvus down, the embedding model
// down, a pass that died, a collection that was lost, a change of model) ends in the index catching up or saying plainly
// that it has not. The vector store here is the in-memory one with the Milvus contract; semantic.live.integration.test.ts
// runs the same lifecycle on a real Milvus. The embedding model is reached through the real Ollama client and a fake HTTP
// endpoint, so the request the model would receive is the one checked.
import { describe, expect, it } from "vitest";

import { platformFixture, unscoped } from "../platform.testkit.ts";
import { memoryVectorStore } from "../vector-store.testkit.ts";
import { INDEX_MAX_ATTEMPTS } from "./retrieval.ts";

const NOW = Date.UTC(2026, 0, 3, 9, 0, 0);
const MODEL = "qwen3-embedding:0.6b";
const COLLECTION = "semantic_glossary_qwen3_embedding_0_6b";
const LIFT = { key: "completed_lift", name: "Completed lift", description: "A 0 to 1 change of State for one LatchID.", synonyms: ["lift count"] };
const TAX = { key: "invoice_tax", name: "Invoice tax", description: "Tax charged on invoices.", synonyms: ["VAT charged"] };
const BY_MEANING = "how often did the latches go up";

/** A stand-in for Ollama's /api/embed: a text points the way of the idea it is about. */
function fakeEmbeddings() {
  const calls: Array<{ model: string; input: string[] }> = [];
  const state = { down: false };
  const vectorOf = (text: string) => /lift|latch|go up|raise/iu.test(text) ? [1, 0.05, 0] : /tax|vat|invoice/iu.test(text) ? [0.05, 1, 0] : [0, 0.05, 1];
  const send = (async (url: string | URL | Request, init?: RequestInit) => {
    if (!String(url).endsWith("/api/embed")) throw new Error(`unexpected request to ${String(url)}`);
    if (state.down) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    const body = JSON.parse(String(init?.body)) as { model: string; input: string[] };
    calls.push(body);
    return new Response(JSON.stringify({ embeddings: body.input.map(vectorOf) }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const passages = () => calls.flatMap(({ input }) => input).filter((text) => !text.startsWith("Instruct:"));
  return { calls, state, send, passages };
}

function setup(options: { embeddings?: boolean; workspaceId?: string; vectorStore?: ReturnType<typeof memoryVectorStore>; background?: boolean } = {}) {
  const clock = { now: NOW };
  const model = fakeEmbeddings();
  const vectors = options.vectorStore ?? memoryVectorStore();
  const fixture = platformFixture({ now: () => clock.now, fetch: model.send, vectorStore: vectors, ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}), ...(options.background ? { background: true } : {}) });
  const { platform, people } = fixture;
  const choose = (embeddingModel: string) => platform.analyticsSettings.save({ ollamaUrl: "http://127.0.0.1:11434", model: "", planner: "deterministic", timeoutMs: 10_000, embeddingModel }, people.admin);
  if (options.embeddings !== false) choose(MODEL);
  const { semantic } = platform;
  /** Proposes a concept and approves it: the registry write that the index has to follow. */
  const approve = async (body: Record<string, unknown>) => {
    const proposed = semantic.propose("concept", body, people.admin, { submit: true });
    return semantic.decideDefinition(proposed.id, proposed.version, true, people.admin);
  };
  const byMeaning = async (query = BY_MEANING) => (await semantic.resolve(query, people.alice)).hits.filter(({ how }) => how === "vector");
  const jobStates = () => unscoped(platform.db).all<{ state: string; op: string }>("SELECT state, op FROM semantic_index_jobs ORDER BY created_at, rowid").map(({ state, op }) => `${op}:${state}`);
  return { fixture, platform, people, semantic, model, vectors, clock, approve, byMeaning, jobStates, choose };
}

describe("an approved definition reaching the vector index", () => {
  it("is findable by its words at once, says its vector is still waiting, and is found by meaning once the queue has run", async () => {
    const { semantic, people, model, vectors, approve, byMeaning } = setup();
    const decided = await approve(LIFT);
    // The registry write succeeded; the caller is told the vector index has not caught up, not that everything is done.
    expect(decided.definition).toMatchObject({ status: "approved", version: 1 });
    expect(decided.index).toMatchObject({ vectors: "on", pending: 1, retryable: 0, failed: 0 });
    expect(vectors.rows()).toHaveLength(0);
    // An exact approved name is answered from the platform database: no model, no Milvus.
    expect((await semantic.resolve("completed lift", people.alice)).hits[0]).toMatchObject({ how: "exact", authoritative: true, title: "Completed lift" });
    expect((await semantic.resolve("lift count", people.alice)).hits[0]).toMatchObject({ how: "exact", authoritative: true });
    expect(model.calls).toHaveLength(0);
    expect(vectors.state.calls.search).toBe(0);
    expect(await byMeaning()).toEqual([]);

    expect(await semantic.index.sync()).toMatchObject({ completed: 1, retryable: 0, failed: 0, waiting: 0 });
    const id = decided.definition.id;
    const [row] = vectors.rows(COLLECTION);
    // What Milvus holds: the vector and the ids that lead back to the registry. No name, no definition, no synonym.
    expect(row).toMatchObject({ workspaceId: "ws_test", scope: "glossary", kind: "concept", entry: `def:${id}`, ref: id, version: 1 });
    expect(Object.keys(row!).sort()).toEqual(["entry", "hash", "kind", "ref", "scope", "vector", "version", "workspaceId"]);
    expect(semantic.index.status()).toMatchObject({ store: "memory", vectors: "on", model: MODEL, collection: COLLECTION, entries: 1, synced: 1, pending: 0, retryable: 0, failed: 0, problem: null });
    expect(semantic.overview(people.admin).index).toMatchObject({ synced: 1 });
    expect(semantic.overview(people.alice).index).toBeUndefined();

    // None of these words is in the definition: only the vectors can find it, and the hit is resolved to the registry record.
    expect(await byMeaning()).toMatchObject([{ kind: "concept", title: "Completed lift", authoritative: true, ref: { definitionId: id, version: 1 } }]);
    // The question is embedded with the model's retrieval instruction; a passage never is.
    expect(model.calls.at(-1)!.input).toEqual([expect.stringMatching(/^Instruct: .*\nQuery: how often did the latches go up$/su)]);
    expect(model.passages()).toEqual(["Completed lift. A 0 to 1 change of State for one LatchID."]);
    expect(await byMeaning("what is the weather tomorrow")).toEqual([]);
  });

  it("runs the queue by itself in a running server: nobody has to ask for the vector to be written", async () => {
    const { semantic, platform, people, vectors, approve, byMeaning } = setup({ background: true });
    platform.start();
    const decided = await approve(LIFT);
    expect(decided.index.pending).toBe(1);
    // No call to sync: the pass the approval queued does it.
    await expect.poll(() => vectors.rows(COLLECTION).length, { timeout: 5_000, interval: 25 }).toBe(1);
    await expect.poll(() => semantic.index.status().synced, { timeout: 5_000, interval: 25 }).toBe(1);
    expect(await byMeaning()).toHaveLength(1);
    semantic.registry.deprecate(decided.definition.id, people.admin);
    await expect.poll(() => vectors.rows(COLLECTION).length, { timeout: 5_000, interval: 25 }).toBe(0);
    platform.close();
  });

  it("queues nothing twice: a rebuild after a restart and a second pass change nothing when the index is in step", async () => {
    const { semantic, vectors, model, approve, jobStates } = setup();
    await approve(LIFT);
    await semantic.index.sync();
    const upserts = vectors.state.calls.upsert;
    semantic.start();
    semantic.start();
    expect(await semantic.index.sync()).toMatchObject({ completed: 0, waiting: 0 });
    expect(jobStates()).toEqual(["upsert:completed"]);
    expect(vectors.state.calls.upsert).toBe(upserts);
    expect(model.passages()).toHaveLength(1);
  });

  it("matches words only, and touches neither the model nor Milvus, when no embedding model is chosen", async () => {
    const { semantic, people, vectors, model, approve, jobStates } = setup({ embeddings: false });
    const decided = await approve(LIFT);
    expect(decided.index).toMatchObject({ vectors: "off", pending: 0 });
    expect(await semantic.index.sync()).toMatchObject({ vectors: "off", completed: 0 });
    expect(jobStates()).toEqual([]);
    expect((await semantic.resolve("completed lift", people.alice)).hits[0]).toMatchObject({ how: "exact", authoritative: true });
    expect(model.calls).toHaveLength(0);
    expect(vectors.state.calls).toMatchObject({ upsert: 0, search: 0 });
    await expect(semantic.indexAction("reindex", people.admin)).rejects.toMatchObject({ status: 409 });
  });
});

describe("corrections and withdrawals", () => {
  it("replaces the vector when a definition is corrected, and never finds the new version through the old version's vector", async () => {
    const { semantic, vectors, approve, byMeaning, jobStates } = setup();
    const first = await approve(LIFT);
    await semantic.index.sync();
    const second = await approve({ ...LIFT, description: "A latch going from down (0) to up (1), counted once per LatchID and moment." });
    expect(second.definition).toMatchObject({ id: first.definition.id, version: 2, status: "approved" });
    // Milvus still holds the vector of version 1's text. It points at text that is no longer the entry's, so it finds nothing.
    expect(vectors.rows(COLLECTION)).toMatchObject([{ version: 1 }]);
    expect(await byMeaning()).toEqual([]);
    expect(await semantic.index.sync()).toMatchObject({ completed: 1, waiting: 0 });
    expect(vectors.rows(COLLECTION)).toMatchObject([{ version: 2, entry: `def:${first.definition.id}` }]);
    expect(await byMeaning()).toMatchObject([{ ref: { definitionId: first.definition.id, version: 2 }, authoritative: true }]);
    expect(jobStates()).toEqual(["upsert:completed", "upsert:completed"]);
  });

  it("supersedes a job whose entry changed again before the queue ran: one write, of the latest text", async () => {
    const { semantic, vectors, approve, jobStates, model } = setup();
    await approve(LIFT);
    await approve({ ...LIFT, description: "A latch going from down to up." });
    expect(jobStates()).toEqual(["upsert:superseded", "upsert:pending"]);
    expect(await semantic.index.sync()).toMatchObject({ completed: 1, waiting: 0 });
    expect(vectors.state.calls.upsert).toBe(1);
    expect(vectors.rows(COLLECTION)).toMatchObject([{ version: 2 }]);
    expect(model.passages()).toEqual(["Completed lift. A latch going from down to up."]);
  });

  it("stops finding a withdrawn definition at once, and removes its vector when the queue runs", async () => {
    const { semantic, people, vectors, approve, byMeaning, jobStates } = setup();
    const { definition } = await approve(LIFT);
    await semantic.index.sync();
    expect(await byMeaning()).toHaveLength(1);
    semantic.registry.deprecate(definition.id, people.admin, "Replaced by the plant's own count");
    // The vector is still in Milvus; the entry it points at is not findable, so neither words nor meaning return it.
    expect(vectors.rows(COLLECTION)).toHaveLength(1);
    expect(await byMeaning()).toEqual([]);
    expect((await semantic.resolve("completed lift", people.alice)).hits.filter(({ authoritative }) => authoritative)).toEqual([]);
    expect(semantic.index.status()).toMatchObject({ entries: 0, pending: 1 });
    expect(await semantic.index.sync()).toMatchObject({ completed: 1, waiting: 0 });
    expect(vectors.rows(COLLECTION)).toEqual([]);
    expect(jobStates()).toEqual(["upsert:completed", "delete:completed"]);
  });
});

describe("failures are kept, retried and reported", () => {
  it("retries a write Milvus refused after a wait, without asking the embedding model again", async () => {
    const { semantic, platform, vectors, model, clock, approve } = setup();
    vectors.state.failUpserts = 1;
    await approve(TAX);
    expect(await semantic.index.sync()).toMatchObject({ completed: 0, retryable: 1, failed: 0, waiting: 1 });
    expect(semantic.index.status()).toMatchObject({ synced: 0, retryable: 1, problem: expect.stringContaining("injected failure") });
    expect(platform.audit.list({ action: "semantic.index.sync" })[0]).toMatchObject({ outcome: "error", detail: { retryable: 1, error: expect.stringContaining("injected failure") } });
    // Not due yet: the pass leaves it alone.
    expect(await semantic.index.sync()).toMatchObject({ completed: 0, waiting: 1 });
    clock.now += 6_000;
    expect(await semantic.index.sync()).toMatchObject({ completed: 1, waiting: 0 });
    expect(model.passages()).toHaveLength(1);
    expect(semantic.index.status()).toMatchObject({ synced: 1, retryable: 0, problem: null });
    expect(platform.audit.list({ action: "semantic.index.sync" })[0]).toMatchObject({ outcome: "allowed", detail: { completed: 1 } });
  });

  it("reports a job as failed after its attempts are used up, leaves it alone, and completes it when an administrator retries", async () => {
    const { semantic, people, model, vectors, approve, jobStates } = setup();
    model.state.down = true;
    await approve(TAX);
    for (let attempt = 1; attempt < INDEX_MAX_ATTEMPTS; attempt++) expect(await semantic.index.sync({ force: true })).toMatchObject({ retryable: 1, failed: 0 });
    expect(await semantic.index.sync({ force: true })).toMatchObject({ retryable: 0, failed: 1, waiting: 0 });
    expect(semantic.index.status()).toMatchObject({ synced: 0, failed: 1, problem: expect.stringContaining("embedding model") });
    expect(semantic.indexStatus(people.admin).jobs).toMatchObject([{ state: "failed", attempts: INDEX_MAX_ATTEMPTS, op: "upsert", error: expect.stringContaining("did not answer") }]);
    // A failed job is not quietly queued again.
    expect(await semantic.index.sync({ force: true })).toMatchObject({ completed: 0, failed: 0, waiting: 0 });
    expect(jobStates()).toEqual(["upsert:failed"]);
    expect(vectors.rows()).toEqual([]);
    model.state.down = false;
    expect(await semantic.indexAction("retry", people.admin)).toMatchObject({ result: { completed: 1, failed: 0 }, status: { synced: 1, failed: 0 } });
  });

  it("takes up a job again when the pass that claimed it never finished", async () => {
    const { semantic, platform, clock, approve } = setup();
    await approve(LIFT);
    unscoped(platform.db).run("UPDATE semantic_index_jobs SET state = 'processing', claim = 'a pass that died', claimed_at = ?", clock.now);
    expect(await semantic.index.sync()).toMatchObject({ completed: 0, waiting: 1 });
    clock.now += 121_000;
    expect(await semantic.index.sync()).toMatchObject({ completed: 1, waiting: 0 });
  });

  it("answers by words while Milvus is down, says so once, and uses vectors again when it is back", async () => {
    const { semantic, platform, people, vectors, clock, approve, byMeaning } = setup();
    await approve(LIFT);
    await semantic.index.sync();
    vectors.state.down = true;
    expect(await byMeaning()).toEqual([]);
    expect(await byMeaning()).toEqual([]);
    expect(platform.audit.list({ action: "semantic.index.search" })).toMatchObject([{ outcome: "error", detail: { error: expect.stringContaining("did not answer") } }]);
    expect(semantic.index.status()).toMatchObject({ vectors: "unavailable", problem: expect.stringContaining("did not answer") });
    // The approved name still resolves: exact lookup never depended on the vector index.
    expect((await semantic.resolve("completed lift", people.alice)).hits[0]).toMatchObject({ how: "exact", authoritative: true });
    vectors.state.down = false;
    clock.now += 31_000;
    expect(await byMeaning()).toHaveLength(1);
    expect(semantic.index.status()).toMatchObject({ vectors: "on", problem: null });
  });
});

describe("recovering the index", () => {
  it("refills a collection that was lost, from the vectors kept beside the text, and removes a vector with no entry", async () => {
    const { semantic, people, vectors, model, approve, byMeaning } = setup();
    await approve(LIFT);
    await approve(TAX);
    await semantic.index.sync();
    vectors.state.collections.clear();
    await vectors.upsert(COLLECTION, [{ entry: "def:gone", workspaceId: "ws_test", scope: "glossary", kind: "concept", ref: "gone", version: 3, hash: "ab", vector: [1, 0, 0] }]);
    expect(await byMeaning()).toEqual([]);
    expect(await semantic.indexAction("repair", people.admin)).toMatchObject({ repaired: { orphans: 1, missing: 2 }, result: { completed: 2, waiting: 0 }, status: { synced: 2 } });
    expect(vectors.rows(COLLECTION).map(({ entry }) => entry).sort()).not.toContain("def:gone");
    expect(vectors.rows(COLLECTION)).toHaveLength(2);
    // The model was asked for each text once, when it was first indexed.
    expect(model.passages()).toHaveLength(2);
    expect(await byMeaning()).toHaveLength(1);
  });

  it("moves every vector to the new model's collection when the embedding model changes, and empties the old one", async () => {
    const { semantic, vectors, model, approve, choose } = setup();
    await approve(LIFT);
    await approve(TAX);
    await semantic.index.sync();
    choose("other-embed:1");
    expect(semantic.index.status()).toMatchObject({ model: "other-embed:1", collection: "semantic_glossary_other_embed_1", synced: 0 });
    expect(await semantic.index.sync()).toMatchObject({ completed: 2, waiting: 0 });
    expect(vectors.rows(COLLECTION)).toEqual([]);
    expect(vectors.rows("semantic_glossary_other_embed_1")).toHaveLength(2);
    // Vectors of one model are never compared with another's: each text was embedded again by the new model.
    expect(model.calls.filter((call) => call.model === "other-embed:1").flatMap(({ input }) => input)).toHaveLength(2);
    expect(semantic.index.status()).toMatchObject({ synced: 2 });
  });

  it("brings an index written before vectors moved to Milvus into it at the next start, document passages included", async () => {
    const { semantic, people, platform, vectors, approve } = setup();
    await approve(LIFT);
    semantic.addDocument({ title: "Plant handbook", source: "handbook.pdf", version: "1", text: "A latch is lifted by the crane." }, people.admin);
    await semantic.index.sync();
    // As the previous release left it: no hash of the text, nothing known about Milvus, no jobs.
    vectors.state.collections.clear();
    unscoped(platform.db).run("DELETE FROM semantic_index_jobs");
    unscoped(platform.db).run("UPDATE semantic_index SET content_hash = NULL, vector_hash = NULL, vector_model = NULL, vector_synced_at = NULL");
    semantic.start();
    expect(await semantic.index.sync()).toMatchObject({ completed: 2, failed: 0, waiting: 0 });
    expect(vectors.rows(COLLECTION).map(({ kind }) => kind).sort()).toEqual(["concept", "document"]);
    expect(semantic.index.status()).toMatchObject({ entries: 2, synced: 2 });
  });

  it("rebuilds the whole index on request: every vector is dropped, computed again and written", async () => {
    const { semantic, people, vectors, model, platform, approve } = setup();
    await approve(LIFT);
    await semantic.index.sync();
    expect(await semantic.indexAction("reindex", people.admin)).toMatchObject({ result: { completed: 1, waiting: 0 }, status: { synced: 1 } });
    expect(vectors.state.calls.clear).toBe(1);
    expect(model.passages()).toHaveLength(2);
    expect(platform.audit.list({ action: "semantic.index.reindex" })[0]).toMatchObject({ outcome: "allowed", detail: { queued: 1 } });
  });
});

describe("who may see and touch the index, and whose vectors are searched", () => {
  it("lets only an administrator run, retry, repair or rebuild it, and only people who explain or approve read its state", async () => {
    const { semantic, people, platform } = setup();
    for (const action of ["sync", "retry", "repair", "reindex"] as const) await expect(semantic.indexAction(action, people.alice)).rejects.toMatchObject({ status: 403 });
    expect(() => semantic.indexStatus(people.alice)).toThrow(expect.objectContaining({ status: 403 }));
    await expect(semantic.indexAction("sync", people.stranger)).rejects.toMatchObject({ status: 403 });
    semantic.roles.save({ stewards: { everyone: false, teams: [], people: ["carol@clinic.test"] }, approvers: { everyone: false, teams: [], people: [] }, fourEyes: false }, people.admin);
    expect(semantic.indexStatus(people.carol).status).toMatchObject({ vectors: "on" });
    await expect(semantic.indexAction("reindex", people.carol)).rejects.toMatchObject({ status: 403 });
    expect(platform.audit.list({ action: "semantic.index.sync" }).length + platform.audit.list({ action: "semantic.index.reindex" }).length).toBe(0);
  });

  it("never finds one workspace's definition from another, though both keep their vectors in the same collection", async () => {
    const shared = memoryVectorStore();
    const first = setup({ workspaceId: "ws_first", vectorStore: shared });
    const second = setup({ workspaceId: "ws_second", vectorStore: shared });
    const lift = await first.approve(LIFT);
    await first.semantic.index.sync();
    // The second workspace has nothing indexed, so it does not even ask; once it has, it finds only its own.
    expect(await second.byMeaning()).toEqual([]);
    const other = await second.approve({ key: "passenger_lift", name: "Passenger lift trip", description: "One ride of the passenger lift between two floors.", synonyms: [] });
    await second.semantic.index.sync();
    expect(shared.rows(COLLECTION).map(({ workspaceId }) => workspaceId).sort()).toEqual(["ws_first", "ws_second"]);
    expect((await second.byMeaning()).map(({ ref }) => ref.definitionId)).toEqual([other.definition.id]);
    expect((await first.byMeaning()).map(({ ref }) => ref.definitionId)).toEqual([lift.definition.id]);
    // Withdrawing and rebuilding in one workspace leaves the other's vectors where they are.
    await second.semantic.indexAction("reindex", second.people.admin);
    second.semantic.registry.deprecate(other.definition.id, second.people.admin);
    await second.semantic.index.sync();
    expect(shared.rows(COLLECTION)).toMatchObject([{ workspaceId: "ws_first", ref: lift.definition.id }]);
    expect(await first.byMeaning()).toHaveLength(1);
  });
});
