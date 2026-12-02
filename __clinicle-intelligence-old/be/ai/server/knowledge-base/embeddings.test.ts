import { createHash } from "node:crypto";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { addHeldSecretScrubber, HELD_SECRET_MASK } from "../../shared/redact.ts";
import { HeldSecrets } from "../vault-store.ts";
import { embeddingModelStatus, loopbackEmbeddingUrl, ollamaKnowledgeRanking, prepareKnowledgeVectors, RANKED_PASSAGE_MAX, warmEmbeddingModel } from "./embeddings.ts";
import { collectionFor, setDefaultVectorStore, type VectorStore } from "./vector-store.ts";
import { createMemoryVectorStore } from "./vector-store.testing.ts";

// Every test starts with an empty vector database, as a fresh Milvus would be.
beforeEach(() => setDefaultVectorStore(createMemoryVectorStore()));

it("uses only an Ollama provider explicitly configured on loopback", () => {
  expect(loopbackEmbeddingUrl({ catalog: "ollama", url: "http://127.0.0.1:11434/v1" })).toBe("http://127.0.0.1:11434/api/embed");
  expect(loopbackEmbeddingUrl({ catalog: "lmstudio", url: "http://localhost:11434/v1" })).toBeUndefined();
  expect(loopbackEmbeddingUrl({ catalog: "ollama", url: "https://example.test/v1" })).toBeUndefined();
  expect(loopbackEmbeddingUrl({ catalog: "ollama", url: "http://username:password@localhost:11434/v1" })).toBeUndefined();
});

it("ranks multilingual paraphrases and only embeds unchanged passages once", async () => {
  const send = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ embeddings: [[0, 5], [0, 1], [1, 0]] }))
    .mockResolvedValueOnce(Response.json({ embeddings: [[0, 3]] }));
  const url = "http://127.0.0.1:11434/api/embed";
  const rank = ollamaKnowledgeRanking(url, new AbortController().signal, send);
  const passages = ["Domestic hotels have a reimbursement cap.", "Expense claims go to Finance."];
  expect(await rank(["ما الحد الأقصى للتعويض عن الفندق؟"], passages)).toEqual([[1, 0]]);
  expect(await rank(["¿Cuánto puedo reclamar por un hotel?"], passages)).toEqual([[1, 0]]);
  expect(send.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).input.length)).toEqual([3, 1]);
  expect(send.mock.calls[0]?.[1]?.redirect).toBe("error");
});

it("falls back when the local embedding runtime is unavailable", async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ error: "model not found" }, { status: 404 }));
  const rank = ollamaKnowledgeRanking("http://localhost:11434/api/embed", new AbortController().signal, send);
  expect(await rank(["Question"], ["Source"])).toBeNull();
  expect(await rank(["Repeat"], ["Source"])).toBeNull();
  expect(send).toHaveBeenCalledTimes(1);
});

it("starts the embedding timeout when ranking starts, not when the ranking is created", async () => {
  let live: boolean | undefined;
  const send = vi.fn<typeof fetch>(async (_url, init) => {
    live = !init?.signal?.aborted;
    return Response.json({ embeddings: [[1, 0], [1, 0]] });
  });
  const rank = ollamaKnowledgeRanking("http://127.0.0.1:11435/api/embed", new AbortController().signal, send, 50);
  await new Promise((resolve) => setTimeout(resolve, 80));
  expect(await rank(["Question"], ["Source"])).toEqual([[1]]);
  expect(live).toBe(true);
});

it("backs off after its own timeout but not after the caller cancels", async () => {
  const hang: typeof fetch = (_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
  });
  const slow = vi.fn(hang);
  const timedOut = ollamaKnowledgeRanking("http://127.0.0.1:11436/api/embed", new AbortController().signal, slow, 20);
  expect(await timedOut(["Question"], ["Source"])).toBeNull();
  expect(await timedOut(["Question"], ["Source"])).toBeNull();
  expect(slow).toHaveBeenCalledTimes(1);

  const caller = new AbortController();
  const cancelled = vi.fn(hang);
  const rank = ollamaKnowledgeRanking("http://127.0.0.1:11437/api/embed", caller.signal, cancelled, 10_000);
  const pending = rank(["Question"], ["Source"]);
  caller.abort();
  expect(await pending).toBeNull();
  const retry = ollamaKnowledgeRanking("http://127.0.0.1:11437/api/embed", new AbortController().signal, cancelled, 20);
  await retry(["Question"], ["Source"]);
  // The cancelled question never reached Ollama (it stopped at the vector database); the retry did: no back-off.
  expect(cancelled).toHaveBeenCalledTimes(1);
});

it("drops similarities below the model's measured floor, with a stricter floor for non-Latin questions", async () => {
  const send = vi.fn<typeof fetch>(async (_url, init) => {
    const { input } = JSON.parse(String(init?.body)) as { input: string[] };
    expect(input[0]).toMatch(/^search_query: /u);
    expect(input.at(-1)).toMatch(/^search_document: /u);
    return Response.json({ embeddings: [[1, 0], [1, 0], [0.55, Math.sqrt(1 - 0.55 ** 2)], [0.7, Math.sqrt(1 - 0.49)], [0.8, 0.6]] });
  });
  const rank = ollamaKnowledgeRanking("http://127.0.0.1:11438/api/embed", new AbortController().signal, send, 8_000, "nomic-embed-text:latest");
  const scores = await rank(["Hotel cap?", "ما الحد؟"], ["a", "b", "c"]);
  expect(scores?.[0]?.map((score) => Number(score.toFixed(2)))).toEqual([0, 0.7, 0.8]);
  expect(scores?.[1]?.map((score) => Number(score.toFixed(2)))).toEqual([0, 0, 0.8]);
});


it("keeps a semantic match only when it stands out from the other passages, not merely above the floor", async () => {
  const unit = (similarity: number) => [similarity, Math.sqrt(1 - similarity ** 2)];
  const flat = [0.66, 0.65, 0.64, 0.66, 0.65, 0.63, 0.64, 0.65, 0.66, 0.64];
  const standout = [0.74, 0.5, 0.48, 0.52, 0.49, 0.51, 0.47, 0.5, 0.48, 0.52];
  const send = vi.fn<typeof fetch>(async (_url, init) => {
    const { input } = JSON.parse(String(init?.body)) as { input: string[] };
    return Response.json({ embeddings: input.map((text) => text.startsWith("search_query:") ? [1, 0] : unit(text.includes("flat") ? flat[Number(text.split("#")[1])]! : standout[Number(text.split("#")[1])]!)) });
  });
  const rank = (kind: string) => ollamaKnowledgeRanking(`http://127.0.0.1:1144${kind === "flat" ? 1 : 2}/api/embed`, new AbortController().signal, send, 8_000, "nomic-embed-text")(
    ["Question"], Array.from({ length: 10 }, (_, index) => `${kind} passage #${index}`));
  expect((await rank("flat"))?.[0]?.every((score) => score === 0), "a flat field above the floor sends nothing").toBe(true);
  expect((await rank("standout"))?.[0]?.map((score) => score > 0)).toEqual([true, false, false, false, false, false, false, false, false, false]);
});

it("reads a pool's mean and spread once a query, however many passages stand above the floor", async () => {
  let reads = 0;
  class Counted extends Array<number> {
    override reduce(...given: unknown[]): never { reads += 1; return (super.reduce as (...all: unknown[]) => never).apply(this, given); }
  }
  const memory = createMemoryVectorStore();
  const passages = Array.from({ length: 500 }, (_, index) => `Counted passage ${index}.`);
  const store: VectorStore = {
    ...memory,
    has: async (_collection, ids) => ids.map(() => true),
    similarities: async (_collection, queries, ids) => queries.map(() => Counted.from(ids, (_, at) => (at === 7 ? 0.99 : 0.8))),
  };
  const send = vi.fn<typeof fetch>(async () => Response.json({ embeddings: [[1, 0], [1, 0]] }));
  const scores = await ollamaKnowledgeRanking("http://127.0.0.1:11451/api/embed", new AbortController().signal, send, 8_000, "nomic-embed-text", undefined, store)(["One", "Two"], passages);
  expect(scores?.map((row) => [...row].flatMap((score, at) => (score ? [at] : [])))).toEqual([[7], [7]]);
  expect(reads).toBe(4);
});

it("sends the agent's Ollama keep_alive with every embedding request, and none when it has no setting", async () => {
  const send = vi.fn<typeof fetch>(async () => Response.json({ embeddings: [[1, 0], [0, 1]] }));
  await ollamaKnowledgeRanking("http://127.0.0.1:11436/api/embed", new AbortController().signal, send, 8_000, "nomic-embed-text", "30m")(["Q"], ["kept loaded"]);
  await ollamaKnowledgeRanking("http://127.0.0.1:11436/api/embed", new AbortController().signal, send, 8_000, "nomic-embed-text")(["Q"], ["no setting"]);
  expect(send.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).keep_alive)).toEqual(["30m", undefined]);
});

it("warms the embedding model with one tiny request, and says when Ollama refuses it", async () => {
  const send = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ embeddings: [[1, 0]] }))
    .mockResolvedValueOnce(Response.json({ error: "model not found" }, { status: 404 }));
  const signal = new AbortController().signal;
  await warmEmbeddingModel("http://127.0.0.1:11434/api/embed", signal, "qwen3-embedding:0.6b", -1, send);
  expect(JSON.parse(String(send.mock.calls[0]?.[1]?.body))).toEqual({ model: "qwen3-embedding:0.6b", input: ["Hi"], truncate: false, keep_alive: -1 });
  expect(send.mock.calls[0]?.[1]?.redirect).toBe("error");
  await expect(warmEmbeddingModel("http://127.0.0.1:11434/api/embed", signal, "missing", -1, send)).rejects.toMatchObject({ status: 404 });
});

it("says whether the local Ollama has the embedding model, and why not", async () => {
  const tags = (models: unknown[]) => vi.fn<typeof fetch>(async () => Response.json({ models }));
  const now = Date.now();
  const pulled = tags([{ name: "qwen3-embedding:0.6b" }, { name: "nomic-embed-text:latest" }]);
  expect(await embeddingModelStatus("http://127.0.0.1:21434/api/embed", "qwen3-embedding:0.6b", pulled, now)).toBe("ready");
  expect(await embeddingModelStatus("http://127.0.0.1:21434/api/embed", "nomic-embed-text", pulled, now)).toBe("ready");
  expect(pulled.mock.calls[0]?.[0]).toBe("http://127.0.0.1:21434/api/tags");
  expect(pulled.mock.calls[0]?.[1]?.redirect).toBe("error");
  expect(await embeddingModelStatus("http://127.0.0.1:21435/api/embed", "qwen3-embedding:0.6b", tags([{ name: "llama3.2:latest" }]), now)).toBe("model-not-pulled");
  const down = vi.fn<typeof fetch>(async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); });
  expect(await embeddingModelStatus("http://127.0.0.1:21436/api/embed", "m", down, now)).toBe("ollama-not-running");
  const broken = vi.fn<typeof fetch>(async () => new Response("nope", { status: 500 }));
  expect(await embeddingModelStatus("http://127.0.0.1:21437/api/embed", "m", broken, now)).toBe("unreachable");
});

it("asks Ollama again only after a few seconds", async () => {
  const send = vi.fn<typeof fetch>(async () => Response.json({ models: [] }));
  const now = Date.now();
  await embeddingModelStatus("http://127.0.0.1:21438/api/embed", "m", send, now);
  await embeddingModelStatus("http://127.0.0.1:21438/api/embed", "m", send, now + 1_000);
  expect(send).toHaveBeenCalledTimes(1);
  await embeddingModelStatus("http://127.0.0.1:21438/api/embed", "m", send, now + 6_000);
  expect(send).toHaveBeenCalledTimes(2);
});

it("prepares a whole library ahead of the questions, then ranks every prepared passage while embedding only the question", async () => {
  const url = "http://127.0.0.1:21440/api/embed";
  const library = Array.from({ length: 200 }, (_, index) => `Passage ${index} about ward routine number ${index}.`);
  const vector = (index: number) => Array.from({ length: 8 }, (_, dimension) => (dimension === index % 8 ? 1 : 0.01));
  const send = vi.fn<typeof fetch>(async (_url, init) => {
    const { input } = JSON.parse(String(init?.body)) as { input: string[] };
    return Response.json({ embeddings: input.map((text) => vector(Number(/Passage (\d+)/u.exec(text)?.[1] ?? 3))) });
  });
  expect(await prepareKnowledgeVectors(url, library, { model: "nomic-embed-text", send })).toBe(200);
  expect(send.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).input.length)).toEqual([24, 24, 24, 24, 24, 24, 24, 24, 8]);
  expect(await prepareKnowledgeVectors(url, library, { model: "nomic-embed-text", send })).toBe(0);

  send.mockClear();
  const rank = ollamaKnowledgeRanking(url, new AbortController().signal, send, 8_000, "nomic-embed-text");
  expect((await rank.cached!(library)).every(Boolean)).toBe(true);
  const scores = await rank(["Passage 3 question"], library);
  expect(scores?.[0]).toHaveLength(200);
  expect(send.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).input.length)).toEqual([1]);
});

it("embeds at most the cap of new passages during a question", async () => {
  const send = vi.fn<typeof fetch>(async () => Response.json({ embeddings: [] }));
  const rank = ollamaKnowledgeRanking("http://127.0.0.1:21441/api/embed", new AbortController().signal, send);
  const unseen = Array.from({ length: RANKED_PASSAGE_MAX + 1 }, (_, index) => `Unseen passage ${index}.`);
  expect(await rank(["Question"], unseen)).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

it("hands the vector database the asker's signal, so nothing more is asked of it once they leave", async () => {
  const asker = new AbortController();
  const memory = createMemoryVectorStore();
  const signals: Array<[string, AbortSignal | undefined]> = [];
  const store: VectorStore = {
    ...memory,
    has: (collection, ids, signal) => { signals.push(["has", signal]); return memory.has(collection, ids); },
    put: (collection, rows, signal) => { signals.push(["put", signal]); return memory.put(collection, rows); },
    similarities: (collection, queries, ids, signal) => { signals.push(["similarities", signal]); return memory.similarities(collection, queries, ids); },
  };
  const send = vi.fn<typeof fetch>(async () => Response.json({ embeddings: [[1, 0], [1, 0]] }));
  await ollamaKnowledgeRanking("http://127.0.0.1:11450/api/embed", asker.signal, send, 8_000, "nomic-embed-text", undefined, store)(["Q"], ["P"]);
  expect(signals).toEqual([["has", asker.signal], ["put", asker.signal], ["similarities", asker.signal]]);
});

describe("a value held while vectors are being made", () => {
  const CODE = "Zebra-Quartz-7781";
  const library = Array.from({ length: 60 }, (_, index) => `Passage ${index} about doors. The ward door code is ${CODE} for staff number ${index}.`);
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  /** A scrubber saying what it holds, as the Vault's does; `hold` starts holding the code. */
  const scrubber = () => {
    const held: string[] = [];
    let generation = 0;
    const remove = addHeldSecretScrubber((text) => held.reduce((out, value) => out.split(value).join(HELD_SECRET_MASK), text), () => ({ generation, holds: held.length > 0, forms: held }));
    return { hold: () => { held.push(CODE); generation += 1; }, remove };
  };
  /** An /api/embed recording each batch's inputs; `during(n)` runs as the n-th batch arrives. */
  const embedder = (during: (call: number) => void = () => {}) => {
    const inputs: string[][] = [];
    const send = vi.fn<typeof fetch>(async (_url, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      inputs.push(input);
      during(inputs.length);
      return Response.json({ embeddings: input.map(() => [1, 0, 0]) });
    });
    return { send, inputs };
  };

  it("is never sent nor stored by the background preparation once held, in any later batch (security review)", async () => {
    const held = scrubber();
    try {
      const store = createMemoryVectorStore();
      const { send, inputs } = embedder((call) => { if (call === 1) held.hold(); });
      // Held while the first batch is being embedded: that batch was sent before, but it is not stored either.
      expect(await prepareKnowledgeVectors("http://127.0.0.1:21450/api/embed", library, { send, store })).toBe(36);
      expect(inputs.map((batch) => batch.length)).toEqual([24, 24, 12]);
      expect(inputs.slice(1).flat().join("\n")).not.toContain(CODE);
      expect(inputs.slice(1).flat().every((text) => text.includes(HELD_SECRET_MASK))).toBe(true);
      const rows = [...store.collections.get(collectionFor("qwen3-embedding:0.6b"))!.values()];
      expect(rows).toHaveLength(36);
      expect(rows.map(({ text }) => text).join("\n")).not.toContain(CODE);
      // Each row's id is that of its text as stored, the text a question's ranking embeds (masked as it is sent).
      expect(rows.every(({ id, text }) => id === sha(text))).toBe(true);
      expect(rows.map(({ text }) => text)).toEqual(library.slice(24).map((text) => text.split(CODE).join(HELD_SECRET_MASK)));
    } finally {
      held.remove();
    }
  });

  it("sends and stores exactly the prepared texts while nothing is held", async () => {
    const held = scrubber();
    try {
      const store = createMemoryVectorStore();
      const { send, inputs } = embedder();
      expect(await prepareKnowledgeVectors("http://127.0.0.1:21451/api/embed", library, { send, store, model: "nomic-embed-text" })).toBe(60);
      expect(inputs.flat()).toEqual(library.map((text) => `search_document: ${text}`));
      const rows = [...store.collections.get(collectionFor("nomic-embed-text"))!.values()];
      expect(rows.map(({ id, text }) => [id, text])).toEqual(library.map((text) => [sha(text), text]));
    } finally {
      held.remove();
    }
  });

  it("stops a question's ranking before the batch holding a value held since it was asked, sending and storing nothing more (security review)", async () => {
    const held = scrubber();
    try {
      // Held while the database is asked which passages it has: nothing is embedded.
      const store = createMemoryVectorStore();
      const asked = { ...store, has: async (collection: string, ids: readonly string[]) => { held.hold(); return store.has(collection, ids); } };
      const first = embedder();
      const url = "http://127.0.0.1:21452/api/embed";
      expect(await ollamaKnowledgeRanking(url, new AbortController().signal, first.send, 8_000, undefined, undefined, asked)(["Where is the door code?"], library.slice(0, 10))).toBeNull();
      expect(first.send).not.toHaveBeenCalled();
      expect(store.collections.size).toBe(0);
      held.remove();
      // Not marked unavailable: the next question is ranked.
      const next = embedder();
      expect(await ollamaKnowledgeRanking(url, new AbortController().signal, next.send, 8_000, undefined, undefined, store)(["Where is the door code?"], library.slice(0, 10))).toHaveLength(1);
      expect(next.send).toHaveBeenCalledTimes(1);
    } finally {
      held.remove();
    }
  });

  it("stores nothing of a question's ranking once a value in its passages is held mid-batch, nor sends a later batch (security review)", async () => {
    const held = scrubber();
    const cleanups = [held.remove];
    try {
      const store = createMemoryVectorStore();
      const { send, inputs } = embedder((call) => { if (call === 1) held.hold(); });
      const rank = ollamaKnowledgeRanking("http://127.0.0.1:21453/api/embed", new AbortController().signal, send, 8_000, undefined, undefined, store);
      expect(await rank(["Where is the door code?"], library.slice(0, 40))).toBeNull();
      expect(inputs).toHaveLength(1);
      expect(store.collections.size).toBe(0);
      held.remove();
      // One batch, held while it is embedded: sent before it was held, but not stored.
      const heldAgain = scrubber();
      cleanups.push(heldAgain.remove);
      const one = embedder((call) => { if (call === 1) heldAgain.hold(); });
      const again = ollamaKnowledgeRanking("http://127.0.0.1:21454/api/embed", new AbortController().signal, one.send, 8_000, undefined, undefined, store);
      expect(await again(["Where is the door code?"], library.slice(40, 45).map((text) => text.replace("Passage", "Section")))).toBeNull();
      expect(one.inputs).toHaveLength(1);
      expect(store.collections.size).toBe(0);
    } finally {
      for (const remove of cleanups) remove();
    }
  });

  /** The Vault's own scrubber (HeldSecrets: longest value first), holding `values` from the start or once `hold` is called. */
  const vault = (...values: string[]) => {
    const saved = [...values];
    const stored = { version: 0, secretValues: () => saved };
    const secrets = new HeldSecrets(stored);
    const remove = addHeldSecretScrubber((text) => secrets.scrub(text), () => secrets.state());
    return { hold: (value: string) => { saved.push(value); stored.version += 1; }, remove };
  };
  const rowsIn = (store: ReturnType<typeof createMemoryVectorStore>, model = "qwen3-embedding:0.6b") => [...(store.collections.get(collectionFor(model))?.values() ?? [])];

  it("stores one row, counted once, for passages that differ only by held values (security review)", async () => {
    const held = vault("Alpha-Secret-1111", "Bravo-Secret-2222", "Gamma-Secret-3333");
    try {
      const store = createMemoryVectorStore();
      const puts: string[][] = [];
      const recorded = { ...store, put: async (...[collection, rows]: Parameters<typeof store.put>) => { puts.push(rows.map(({ id }) => id)); return store.put(collection, rows); } };
      const filler = Array.from({ length: 22 }, (_, index) => `Ward routine number ${index}.`);
      // The first two share a batch; the third is in the next one, with a passage of its own.
      const passages = ["Door code: Alpha-Secret-1111", "Door code: Bravo-Secret-2222", ...filler, "Door code: Gamma-Secret-3333", "Night code: Alpha-Secret-1111"];
      const { send, inputs } = embedder();
      expect(await prepareKnowledgeVectors("http://127.0.0.1:21460/api/embed", passages, { send, store: recorded })).toBe(24);
      expect(inputs.map((batch) => batch.length)).toEqual([24, 2]);
      expect(puts.map((ids) => ids.length)).toEqual([23, 1]);
      expect(new Set(puts.flat()).size).toBe(24);
      expect(rowsIn(store)).toHaveLength(24);
    } finally {
      held.remove();
    }
  });

  // Weak saved values that the models' fixed instructions happen to contain.
  it.each([
    ["qwen3-embedding:0.6b", "question", 21461],
    ["nomic-embed-text", "search_query", 21462],
    ["nomic-embed-text", "search_document", 21463],
  ])("still ranks by meaning and prepares with %s while a held value shows only in its fixed instruction: %s (security review)", async (model, weak, port) => {
    const held = vault(weak);
    try {
      const url = `http://127.0.0.1:${port}/api/embed`;
      const store = createMemoryVectorStore();
      const ranked = embedder();
      const rank = ollamaKnowledgeRanking(url, new AbortController().signal, ranked.send, 8_000, model, undefined, store);
      expect(await rank(["opening hours?"], ["We open at 9."])).toHaveLength(1);
      expect(ranked.inputs.flat()).toHaveLength(2);
      expect(rowsIn(store, model).map(({ text }) => text)).toEqual(["We open at 9."]);
      const prepared = embedder();
      expect(await prepareKnowledgeVectors(url, ["We close at 5."], { send: prepared.send, store, model })).toBe(1);
      // The caller's own text holding it is still never sent.
      const refused = embedder();
      const again = ollamaKnowledgeRanking(url, new AbortController().signal, refused.send, 8_000, model, undefined, store);
      expect(await again([`is ${weak} open?`], ["We open at 9."])).toBeNull();
      expect(await again(["opening hours?"], [`The ${weak} desk.`])).toBeNull();
      expect(refused.send).not.toHaveBeenCalled();
    } finally {
      held.remove();
    }
  });

  // A held value made of the end of the fixed instruction and the start of the caller's text. The second case also
  // holds a longer value inside the instruction that overlaps it, which the Vault masks first.
  it.each([
    [["ent: Qx7Plo"], 21464],
    [["search_document", "ment: Qx7Plo"], 21465],
  ])("the background preparation never sends a text that only the model's instruction completes into a held value: %j (security review)", async (values, port) => {
    const held = vault(...values);
    try {
      const url = `http://127.0.0.1:${port}/api/embed`;
      const store = createMemoryVectorStore();
      const { send, inputs } = embedder();
      const passages = ["Qx7Plo is the wifi", "We open at 9.", "The wifi is Qx7Plo"];
      expect(await prepareKnowledgeVectors(url, passages, { send, store, model: "nomic-embed-text" })).toBe(2);
      expect(inputs).toEqual([["search_document: We open at 9.", "search_document: The wifi is Qx7Plo"]]);
      expect(rowsIn(store, "nomic-embed-text").map(({ text }) => text)).toEqual(passages.slice(1));
      // A batch with nothing left to send makes no request.
      const alone = embedder();
      expect(await prepareKnowledgeVectors(url, [passages[0]!], { send: alone.send, store, model: "nomic-embed-text" })).toBe(0);
      expect(alone.send).not.toHaveBeenCalled();
      const asked = embedder();
      const rank = ollamaKnowledgeRanking(url, new AbortController().signal, asked.send, 8_000, "nomic-embed-text", undefined, createMemoryVectorStore());
      expect(await rank(["wifi?"], [passages[0]!])).toBeNull();
      expect(asked.send).not.toHaveBeenCalled();
    } finally {
      held.remove();
    }
  });

  it("never sends a question that only the model's instruction completes into a held value, beside a value inside that instruction (security review)", async () => {
    const held = vault("search_query", "query: Qx7Plo");
    try {
      const { send } = embedder();
      const rank = ollamaKnowledgeRanking("http://127.0.0.1:21466/api/embed", new AbortController().signal, send, 8_000, "nomic-embed-text", undefined, createMemoryVectorStore());
      expect(await rank(["Qx7Plo wifi?"], ["We open at 9."])).toBeNull();
      expect(send).not.toHaveBeenCalled();
    } finally {
      held.remove();
    }
  });

  it("stores no passage that the model's instruction completes into a value held while it was embedded (security review)", async () => {
    const held = vault();
    try {
      const store = createMemoryVectorStore();
      const prepared = embedder(() => held.hold("ent: Qx7Plo"));
      expect(await prepareKnowledgeVectors("http://127.0.0.1:21467/api/embed", ["Qx7Plo is the wifi", "We open at 9."], { send: prepared.send, store, model: "nomic-embed-text" })).toBe(1);
      expect(rowsIn(store, "nomic-embed-text").map(({ text }) => text)).toEqual(["We open at 9."]);
      const ranked = embedder(() => held.hold("ent: Mv3Tra"));
      const target = createMemoryVectorStore();
      const rank = ollamaKnowledgeRanking("http://127.0.0.1:21468/api/embed", new AbortController().signal, ranked.send, 8_000, "nomic-embed-text", undefined, target);
      expect(await rank(["wifi?"], ["Mv3Tra is the guest wifi"])).toBeNull();
      expect(ranked.send).toHaveBeenCalledTimes(1);
      expect(target.collections.size).toBe(0);
    } finally {
      held.remove();
    }
  });
});

describe("a model name that resolves to no usable profile", () => {
  it.each(["__proto__", "constructor"])("throws to the caller before anything is sent (%s)", async (model) => {
    const send = vi.fn<typeof fetch>();
    const rank = ollamaKnowledgeRanking("http://127.0.0.1:11434/api/embed", new AbortController().signal, send, 50, model);
    await expect(rank(["a question"], [])).rejects.toThrow(TypeError);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("the background preparation with nothing held", () => {
  it("stores two texts that share an id (lone surrogates) as it always has: both rows, both counted", async () => {
    const store = createMemoryVectorStore();
    const put = vi.spyOn(store, "put");
    setDefaultVectorStore(store);
    const send = vi.fn<typeof fetch>(async (_url, init) => Response.json({ embeddings: (JSON.parse(String(init?.body)) as { input: string[] }).input.map(() => [1, 0]) }));
    await expect(prepareKnowledgeVectors("http://127.0.0.1:11497/api/embed", ["a passage \ud800", "a passage \udc00"], { send })).resolves.toBe(2);
    expect(put.mock.calls[0]![1]).toHaveLength(2);
  });
});
