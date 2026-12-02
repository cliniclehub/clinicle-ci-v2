// Search data stored before a value was held (DECISIONS 107): the tick that runs each store's purge, and the two
// Milvus stores' reads and deletes, against a Milvus that keeps its rows in memory. No real Milvus or Ollama.
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { addHeldSecretScrubber, heldLastingForms, maskHeld } from "../shared/redact.ts";
import { heldStoredPurge, holdsAny } from "./held-stored.ts";
import { createMilvusVectorStore as platformMilvus, vectorKey } from "./agent-platform/vector-store.ts";
import { collectionFor, createMilvusVectorStore as knowledgeMilvus } from "./knowledge-base/vector-store.ts";
import { HOSTED_MASKING, LOCAL_MASKING, heldCutSinceTexts, knowledgePassageTexts } from "./knowledge-base/answer.ts";
import { prepareKnowledgeVectors } from "./knowledge-base/embeddings.ts";
import { unshadowedChunk } from "./knowledge-base/store.ts";
import { createMemoryVectorStore } from "./knowledge-base/vector-store.testing.ts";
import { SecretVault } from "./secret-vault.ts";
import { HeldSecrets, VaultStore } from "./vault-store.ts";

const SAVED = "Zq7wXpass";
const removals: Array<() => void> = [];
afterEach(() => { while (removals.length) removals.pop()!(); });
/** Holds these values from now on as the server's scrubbers do: saved forms, and one-time codes apart. */
function hold(forms: string[], codes: string[] = []) {
  const held = { forms, codes };
  const texts = () => ({ forms: held.forms, codes: held.codes });
  removals.push(addHeldSecretScrubber((text) => maskHeld(text, [texts()]), () => ({ generation: 1, holds: held.forms.length + held.codes.length > 0, forms: [...held.forms, ...held.codes] }), texts));
  return held;
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
type Row = Record<string, string>;

/** A Milvus REST API over rows in memory: the filters the two stores write (`id like`, `id in`, a workspace and scope). */
function fakeMilvus(collections: Record<string, Row[]>) {
  const calls: Array<{ path: string; body: Record<string, any> }> = [];
  const state = { down: false };
  const matches = (filter: string, row: Row) => {
    const like = /id like "([0-9a-f]*)%"/u.exec(filter);
    const inList = /id in \[([^\]]*)\]/u.exec(filter);
    const tenant = /workspace_id == "([^"]+)" and scope == "([^"]+)"/u.exec(filter);
    return (!like || row.id!.startsWith(like[1]!)) && (!inList || inList[1]!.split(",").map((one) => one.replaceAll('"', "")).includes(row.id!))
      && (!tenant || (row.workspace_id === tenant[1] && row.scope === tenant[2]));
  };
  const send = vi.fn<typeof fetch>(async (input, init) => {
    const path = new URL(String(input)).pathname.replace("/v2/vectordb/", "");
    const body = JSON.parse(String(init?.body)) as Record<string, any>;
    calls.push({ path, body });
    if (state.down) throw new TypeError("fetch failed");
    const rows = collections[body.collectionName as string] ?? [];
    const ok = (data: unknown = {}) => Response.json({ code: 0, data });
    if (path === "collections/list") return ok(Object.keys(collections));
    if (path === "collections/has") return ok({ has: body.collectionName in collections });
    if (path === "entities/query") return ok(rows.filter((row) => matches(body.filter, row)).slice(0, body.limit).map((row) => Object.fromEntries(["id", ...body.outputFields].map((field: string) => [field, row[field]]))));
    if (path === "entities/delete") { collections[body.collectionName] = rows.filter((row) => !matches(body.filter, row)); return ok(); }
    return ok();
  });
  /** Every id a call named. */
  const named = () => calls.flatMap(({ body }) => String(body.filter ?? "").match(/[0-9a-f]{64}/gu) ?? []);
  return { calls, send, state, named, collections };
}

describe("the tick that purges stored search data", () => {
  it("runs nothing while nothing is held, and nothing for one-time codes alone", async () => {
    const purge = vi.fn(async () => 0);
    const tick = heldStoredPurge({ store: purge });
    await tick();
    hold([], ["482913"]);
    await tick();
    expect(purge).not.toHaveBeenCalled();
  });

  it("runs each store once for each change of what is held, and again after a restart", async () => {
    const held = hold([SAVED]);
    const purge = vi.fn(async (holds: (value: unknown) => boolean) => holds(`the wifi is ${SAVED}`));
    const tick = heldStoredPurge({ store: purge });
    await tick();
    await tick();
    expect(purge).toHaveBeenCalledTimes(1);
    await expect(purge.mock.results[0]!.value).resolves.toBe(true);
    held.forms = [SAVED, "Other-saved-1"];
    await tick();
    expect(purge).toHaveBeenCalledTimes(2);
    // A new server (a restart) remembers nothing: it runs again.
    await heldStoredPurge({ store: purge })();
    expect(purge).toHaveBeenCalledTimes(3);
  });

  it("tries a store that failed again on the next tick, and does not run one that already finished", async () => {
    hold([SAVED]);
    const failing = vi.fn<(holds: (value: unknown) => boolean) => Promise<unknown>>().mockRejectedValueOnce(new Error(`Milvus said ${SAVED}`)).mockResolvedValue(1);
    const working = vi.fn(async () => 1);
    const tick = heldStoredPurge({ failing, working });
    await expect(tick()).resolves.toBeUndefined();
    await tick();
    await tick();
    expect(failing).toHaveBeenCalledTimes(2);
    expect(working).toHaveBeenCalledTimes(1);
  });

  it("finds a held value only as it is written, in text and in a JSON value's strings, and never a one-time code", () => {
    hold([SAVED], ["482913"]);
    const holds = holdsAny([SAVED]);
    expect(holds(`x ${SAVED} y`)).toBe(true);
    expect(holds([{ body: `a${SAVED}` }, null])).toBe(true);
    expect(holds(SAVED.toLowerCase())).toBe(false);
    expect(holds("the code 482913")).toBe(false);
    expect(holds({ [SAVED]: "key only" })).toBe(false);
  });
});

describe("the Knowledge Base's stored passages", () => {
  const passage = (text: string) => ({ id: sha(text), text });

  it("deletes the passages whose stored text holds a held value, naming only ids the collection holds, and keeps the rest", async () => {
    hold([SAVED]);
    const held = passage(`Front desk: the guest wifi password is ${SAVED}.`);
    const plain = passage("Visitors sign in at the front desk.");
    const milvus = fakeMilvus({ knowledge_qwen3_embedding_0_6b: [held, plain], semantic_glossary_x: [passage(`other ${SAVED}`)] });
    const store = knowledgeMilvus({ send: milvus.send });
    expect(await store.removeHeld!(holdsAny([SAVED]))).toBe(1);
    expect(milvus.collections.knowledge_qwen3_embedding_0_6b!.map(({ id }) => id)).toEqual([plain.id]);
    // Another store's collection is not the Knowledge Base's.
    expect(milvus.collections.semantic_glossary_x).toHaveLength(1);
    expect(milvus.calls.filter(({ path }) => path === "entities/delete").map(({ body }) => body.filter)).toEqual([`id in ["${held.id}"]`]);
    // Nothing sent holds the value itself.
    expect(JSON.stringify(milvus.calls)).not.toContain(SAVED);
  });

  it("reads a large collection in slices of ids, none past a page, and finds a held passage in each", async () => {
    const rows = Array.from({ length: 4000 }, (_, at) => passage(at % 1000 === 7 ? `row ${at} holds ${SAVED}` : `row ${at}`));
    const milvus = fakeMilvus({ knowledge_m: rows });
    const store = knowledgeMilvus({ send: milvus.send });
    expect(await store.removeHeld!(holdsAny([SAVED]))).toBe(4);
    expect(milvus.collections.knowledge_m).toHaveLength(3996);
    const queries = milvus.calls.filter(({ path }) => path === "entities/query");
    expect(queries.every(({ body }) => body.limit === 200)).toBe(true);
    expect(queries.map(({ body }) => body.filter)).toContain('id like "%"');
    expect(queries.some(({ body }) => /id like "[0-9a-f]{2}%"/u.test(body.filter))).toBe(true);
    expect(new Set(milvus.named())).toEqual(new Set(rows.filter(({ text }) => text.includes(SAVED)).map(({ id }) => id)));
  });

  it("throws while Milvus is down, deleting nothing", async () => {
    const milvus = fakeMilvus({ knowledge_m: [passage(`holds ${SAVED}`)] });
    milvus.state.down = true;
    await expect(knowledgeMilvus({ send: milvus.send }).removeHeld!(holdsAny([SAVED]))).rejects.toThrow();
    expect(milvus.collections.knowledge_m).toHaveLength(1);
  });
});

describe("the agent platform's stored vectors", () => {
  const row = (workspace: string, scope: string, entry: string) => ({ id: vectorKey(workspace, scope as "catalog", entry), workspace_id: workspace, scope, entry });

  it("removes only the entries the collection holds for the workspace and scope, reading them first", async () => {
    const milvus = fakeMilvus({ semantic_catalog_m: [row("ws_a", "catalog", "h1"), row("ws_a", "catalog", "h2"), row("ws_b", "catalog", "h1")] });
    const store = platformMilvus({ send: milvus.send });
    expect(await store.removeExisting!("semantic_catalog_m", "ws_a", "catalog", ["h1", "never-stored"])).toBe(1);
    expect(milvus.collections.semantic_catalog_m!.map(({ workspace_id, entry }) => `${workspace_id}:${entry}`)).toEqual(["ws_a:h2", "ws_b:h1"]);
    // The key of an entry it did not hold is never named to it.
    expect(milvus.named()).not.toContain(vectorKey("ws_a", "catalog", "never-stored"));
    expect(milvus.calls.find(({ path }) => path === "entities/query")!.body.filter).toBe('workspace_id == "ws_a" and scope == "catalog" and id like "%"');
  });

  it("sends nothing for a collection that does not exist", async () => {
    const milvus = fakeMilvus({});
    expect(await platformMilvus({ send: milvus.send }).removeExisting!("semantic_catalog_m", "ws_a", "catalog", ["h1"])).toBe(0);
    expect(milvus.calls.map(({ path }) => path)).toEqual(["collections/has"]);
  });
});

describe("the tick, as values are let go", () => {
  it("does not run a store again when only fewer values are held, and runs it again for a value held again", async () => {
    const held = hold([SAVED, "Other-saved-1"]);
    const purge = vi.fn(async () => 0);
    const tick = heldStoredPurge({ store: purge });
    await tick();
    held.forms = [SAVED];
    await tick();
    expect(purge).toHaveBeenCalledTimes(1);
    held.forms = [SAVED, "Other-saved-1"];
    await tick();
    expect(purge).toHaveBeenCalledTimes(2);
    held.forms = [];
    await tick();
    held.forms = [SAVED];
    await tick();
    expect(purge).toHaveBeenCalledTimes(3);
  });
});

describe("the Knowledge Base's stored passages, cut", () => {
  it("deletes a passage whose end is a held value's first six characters or more, and keeps one that ends with five", async () => {
    hold([SAVED]);
    const sha2 = (text: string) => createHash("sha256").update(text).digest("hex");
    const cut = { id: sha2(`The guest wifi password is ${SAVED.slice(0, 6)}`), text: `The guest wifi password is ${SAVED.slice(0, 6)}` };
    const plain = { id: sha2(`The guest wifi password is ${SAVED.slice(0, 5)}`), text: `The guest wifi password is ${SAVED.slice(0, 5)}` };
    const milvus = fakeMilvus({ knowledge_m: [cut, plain] });
    expect(await knowledgeMilvus({ send: milvus.send }).removeHeld!(holdsAny([SAVED]))).toBe(1);
    expect(milvus.collections.knowledge_m!.map(({ id }) => id)).toEqual([plain.id]);
  });
});

describe("the Knowledge Base's stored passages, a held value in another layout (CONTINUE C1)", () => {
  // Passages are stored as the masking prepared them, their whitespace collapsed inside each line. A CSV header cell and
  // a Data Room spreadsheet's cells keep a tab or two spaces as written until then (fix/held-spreadsheet-cells), so a
  // value saved later with other whitespace than the stored text has is in the row in another layout.
  const csvRows = (count: number) => Array.from({ length: count }, (_, index) => `${index},Ward ${index},short note ${index} for the ward round`);
  const header = (cell: string) => unshadowedChunk("staff.csv", [`id,owner,${cell}`, ...csvRows(3)].join("\r\n"));
  const sheet = (cell: string) => unshadowedChunk("Ward.csv", ["id,owner,note", `1,Admin,${cell}`, ...csvRows(60)].join("\r\n")).map((text) => `Sheet: Ward\n${text}`);
  const FILES = [["a CSV header cell", "staff.csv", header], ["a Data Room .xlsx file's cell", "Kestrel\tHarbour 8812.xlsx", sheet], ["a Google Sheet's cell", "Kestrel  Harbour 8812", sheet]] as const;
  const CASES = [
    { name: "saved with two spaces, written with a tab", saved: ["Kestrel  Harbour 8812"], cards: [] as string[], cell: "code Kestrel\tHarbour 8812" },
    { name: "saved with a tab, written with two spaces", saved: ["Kestrel\tHarbour 8812"], cards: [], cell: "code Kestrel  Harbour 8812" },
    { name: "saved with one space, written with a tab, a held word inside", saved: ["Kestrel Harbour 8812"], cards: ["Harbour"], cell: "code Kestrel\tHarbour 8812" },
    { name: "saved twice in other layouts", saved: ["Kestrel  Harbour 8812", "Harbour"], cards: [], cell: "code Kestrel\tHarbour 8812" },
  ];
  const embed = vi.fn<typeof fetch>(async (_url, init) => Response.json({ embeddings: (JSON.parse(String(init?.body)) as { input: string[] }).input.map((text) => [1, text.length % 7, 0]) }));
  function serverHolds(saved: string[], cards: string[]) {
    const held = new HeldSecrets({ version: 1, secretValues: () => saved });
    removals.push(addHeldSecretScrubber((text) => held.scrub(text), () => held.state(), () => held.texts()));
    const vault = new SecretVault();
    for (const value of cards) vault.mintRef({ botId: "b", threadId: "t" }, "card", value);
    removals.push(addHeldSecretScrubber((text) => vault.scrub(text), () => vault.heldState(), () => vault.texts()));
  }
  const rowsOf = (store: ReturnType<typeof createMemoryVectorStore>) => [...store.collections.values()].flatMap((rows) => [...rows.values()].map(({ id, text }) => ({ id, text: text! })));

  for (const [where, file, passagesOf] of FILES) {
    for (const { name, saved, cards, cell } of CASES) {
      for (const deidentify of [true, false]) {
        it(`deletes it and builds none holding it again: ${name}, in ${where} (${deidentify ? "hosted" : "local"})`, async () => {
          const documents = [{ id: "f1", name: file, passages: passagesOf(cell) }] as never;
          const url = `http://127.0.0.1:2199${deidentify ? 6 : 7}/api/embed`;
          const before = createMemoryVectorStore();
          await prepareKnowledgeVectors(url, knowledgePassageTexts(documents, deidentify), { send: embed, store: before });
          const stored = rowsOf(before);
          expect(stored.filter(({ text }) => /Kestrel/u.test(text))).toHaveLength(1);
          // A file's name is in no stored passage: the purge has nothing of it to delete.
          expect(stored.some(({ text }) => text.includes(file.replace(/\.xlsx$/u, "")))).toBe(false);
          serverHolds(saved, cards);
          const milvus = fakeMilvus({ knowledge_qwen3_embedding_0_6b: stored });
          expect(await knowledgeMilvus({ send: milvus.send }).removeHeld!(holdsAny(heldLastingForms()!))).toBe(1);
          const kept = milvus.collections.knowledge_qwen3_embedding_0_6b!;
          expect(kept).toHaveLength(stored.length - 1);
          expect(kept.map(({ text }) => text).join("\n")).not.toMatch(/Kestrel|8812/u);
          // Built again with the value held: the passage holding it is left out, the others are there already.
          const after = createMemoryVectorStore();
          await after.put(collectionFor("qwen3-embedding:0.6b"), kept.map(({ id, text }) => ({ id, text, vector: Float32Array.of(1, 0, 0) })));
          embed.mockClear();
          await prepareKnowledgeVectors(url, knowledgePassageTexts(documents, deidentify), { send: embed, store: after, heldCut: heldCutSinceTexts(documents, deidentify ? HOSTED_MASKING : LOCAL_MASKING) });
          expect(rowsOf(after).map(({ text }) => text).join("\n")).not.toMatch(/Kestrel|8812/u);
          expect(JSON.stringify(embed.mock.calls)).not.toMatch(/Kestrel|8812/u);
        });
      }
    }
  }

  it("deletes every row of a page while a scrubber holds a value it cannot list, as the Knowledge Base's checks fail closed", async () => {
    hold([SAVED]);
    removals.push(addHeldSecretScrubber((text) => text, () => ({ generation: 1, holds: true })));
    const milvus = fakeMilvus({ knowledge_m: ["Visitors sign in at the front desk.", "The ward opens at eight."].map((text) => ({ id: sha(text), text })) });
    expect(await knowledgeMilvus({ send: milvus.send }).removeHeld!(holdsAny([SAVED]))).toBe(2);
  });

  // Open (DECISIONS 107, owner question G1): the whole value was never stored, so nothing finds it there.
  it.each([["de-identifying (hosted)", "Kestrel Harbour 8812 4471", true, "8812 4471"], ["the credential redaction (local)", "Kestrel Harbour sk-test-AAAAbbbbCCCCdddd1234", false, "sk-test"]] as const)(
    "keeps a passage stored with only part of a value, %s having masked the rest before it was stored", async (_name, value, deidentify, rest) => {
      const documents = [{ id: "f1", name: "notes.txt", passages: unshadowedChunk("notes.txt", `The code is ${value} today.`) }] as never;
      const store = createMemoryVectorStore();
      await prepareKnowledgeVectors(`http://127.0.0.1:2199${deidentify ? 6 : 7}/api/embed`, knowledgePassageTexts(documents, deidentify), { send: embed, store });
      const stored = rowsOf(store);
      expect(stored.map(({ text }) => text).join("\n")).toMatch(/Kestrel Harbour/u);
      expect(stored.map(({ text }) => text).join("\n")).not.toContain(rest);
      serverHolds([value], []);
      expect(await knowledgeMilvus({ send: fakeMilvus({ knowledge_m: stored }).send }).removeHeld!(holdsAny(heldLastingForms()!))).toBe(0);
    });

  it("keeps a passage that holds text near, not in, a value held in another layout", async () => {
    const documents = [{ id: "f1", name: "staff.csv", passages: header("code Kestrel\tHarbour 8813") }] as never;
    const store = createMemoryVectorStore();
    await prepareKnowledgeVectors("http://127.0.0.1:21996/api/embed", knowledgePassageTexts(documents, true), { send: embed, store });
    serverHolds(["Kestrel  Harbour 8812"], []);
    const milvus = fakeMilvus({ knowledge_m: rowsOf(store) });
    expect(await knowledgeMilvus({ send: milvus.send }).removeHeld!(holdsAny(heldLastingForms()!))).toBe(0);
  });
});

describe("the Knowledge Base's stored passages, a value the chunker or the labelling parted", () => {
  // A fresh preparation reads a file's passages before they are labelled and leaves out every one a held value runs
  // into (held-cuts.ts). A row stored before the value was held is read alone and labelled: the purge finds the value
  // there by how the chunker or the labelling parted it.
  const embed = vi.fn<typeof fetch>(async (_url, init) => Response.json({ embeddings: (JSON.parse(String(init?.body)) as { input: string[] }).input.map((text) => [1, text.length % 7, 0]) }));
  const rowsOf = (store: ReturnType<typeof createMemoryVectorStore>) => [...store.collections.values()].flatMap((rows) => [...rows.values()].map(({ id, text }) => ({ id, text: text! })));
  function vaultHolds(saved: string[]) {
    const held = new HeldSecrets({ version: 1, secretValues: () => saved });
    removals.push(addHeldSecretScrubber((text) => held.scrub(text), () => held.state(), () => held.texts()));
  }
  /** Stores `passages` with nothing held, holds `saved`, purges, and builds again: the rows kept, the rows built, and what was embedded again. */
  async function purgeAndBuild(file: string, passages: string[], saved: string[], deidentify: boolean) {
    const documents = [{ id: "f1", name: file, passages }] as never;
    const url = `http://127.0.0.1:2199${deidentify ? 6 : 7}/api/embed`;
    const before = createMemoryVectorStore();
    await prepareKnowledgeVectors(url, knowledgePassageTexts(documents, deidentify), { send: embed, store: before });
    const stored = rowsOf(before);
    vaultHolds(saved);
    const milvus = fakeMilvus({ knowledge_m: stored });
    const removed = await knowledgeMilvus({ send: milvus.send }).removeHeld!(holdsAny(heldLastingForms()!));
    const kept = milvus.collections.knowledge_m!;
    const after = createMemoryVectorStore();
    await after.put(collectionFor("qwen3-embedding:0.6b"), kept.map(({ id, text }) => ({ id, text, vector: Float32Array.of(1, 0, 0) })));
    embed.mockClear();
    await prepareKnowledgeVectors(url, knowledgePassageTexts(documents, deidentify), { send: embed, store: after, heldCut: heldCutSinceTexts(documents, deidentify ? HOSTED_MASKING : LOCAL_MASKING) });
    return { stored: stored.map(({ text }) => text), removed, kept: kept.map(({ text }) => text), built: rowsOf(after).map(({ text }) => text), sent: JSON.stringify(embed.mock.calls) };
  }

  for (const deidentify of [true, false]) {
    it(`deletes both passages of a value the chunker cut, wherever the cut falls (${deidentify ? "hosted" : "local"})`, async () => {
      const VALUE = "Kestrel Harbour Quill Zebra 8812";
      const words = Array.from({ length: 400 }, (_, index) => `word${index}`);
      let cuts = 0;
      for (let at = 100; at < 400; at += 3) {
        while (removals.length) removals.pop()!();
        const passages = unshadowedChunk("notes.txt", [...words.slice(0, at), VALUE, ...words.slice(at)].join(" "));
        const { stored, kept, built, sent } = await purgeAndBuild("notes.txt", passages, [VALUE], deidentify);
        if (!stored.some((text) => text.includes(VALUE))) cuts++;
        // Four characters of the value ("8812") may be left at a cut, as at any cut (DECISIONS 108).
        expect([...kept, ...built].filter((text) => /Kestrel|Harbour|Quill|Zebra/u.test(text)), `at ${at}`).toEqual([]);
        expect(sent, `at ${at}`).not.toMatch(/Kestrel|Harbour|Quill|Zebra/u);
      }
      expect(cuts).toBeGreaterThanOrEqual(2);
    });
  }

  const PARTED = [
    ["a CSV value across two cells", "staff.csv", "id,owner,note\r\n1,Kestrel,Harbour 8812\r\n2,b,c", "Kestrel,Harbour 8812"],
    ["a Markdown table value across two cells", "notes.md", "| a | b |\n|---|---|\n| Kestrel | Harbour 8812 |\n| x | y |", "Kestrel | Harbour 8812"],
    ["a Markdown table cell with an escaped bar", "notes.md", "| a | b |\n|---|---|\n| code | Kestrel\\|Harbour 8812 |\n| x | y |", "Kestrel|Harbour 8812"],
  ] as const;
  for (const [name, file, text, saved] of PARTED) {
    for (const deidentify of [true, false]) {
      it(`deletes a passage whose labelling parted a value, and builds none holding it again: ${name} (${deidentify ? "hosted" : "local"})`, async () => {
        const { stored, removed, kept, built, sent } = await purgeAndBuild(file, unshadowedChunk(file, text), [saved], deidentify);
        expect(stored.filter((one) => /Kestrel/u.test(one))).toHaveLength(1);
        expect(removed).toBe(1);
        expect([...kept, ...built].join("\n")).not.toMatch(/Kestrel|8812/u);
        expect(sent).not.toMatch(/Kestrel|8812/u);
      });
    }
  }

  it("keeps a passage whose cells hold the value's parts apart, or a near value", async () => {
    for (const text of ["id,owner,team,note\r\n1,Kestrel,Blue,Harbour 8812\r\n2,b,c,d", "id,owner,note\r\n1,Kestrel,Harbour 8813\r\n2,b,c"]) {
      while (removals.length) removals.pop()!();
      expect((await purgeAndBuild("staff.csv", unshadowedChunk("staff.csv", text), ["Kestrel,Harbour 8812"], true)).removed, text).toBe(0);
    }
  });
});

describe("the Vault's rule against values of only spaces and quote marks (DECISIONS 110), as the tick reads what is held", () => {
  const QUOTES = "\u201c\u201d\u2018\u2019";
  function vaultHeld() {
    const dir = mkdtempSync(join(tmpdir(), "omb-held-stored-"));
    removals.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new VaultStore({ dataDir: dir });
    const held = new HeldSecrets(store);
    removals.push(addHeldSecretScrubber((text) => held.scrub(text), () => held.state(), () => held.texts()));
    return store;
  }

  it("runs no purge for a value the Vault refused to save", async () => {
    const store = vaultHeld();
    expect(() => store.saveSecret({ name: "Blank", value: QUOTES, source: "settings", bots: "all" })).toThrow();
    const purge = vi.fn(async () => 0);
    await heldStoredPurge({ store: purge })();
    expect(purge).not.toHaveBeenCalled();
  });

  it("purges, for one this server already had, only the passages that hold it exactly", async () => {
    const store = vaultHeld();
    store.saveSecret({ name: "Old", value: QUOTES, source: "settings", bots: [], refOnly: true, moved: true });
    const holding = { id: sha(`He wrote ${QUOTES} here.`), text: `He wrote ${QUOTES} here.` };
    const others = [`She wrote \u201c\u201d and \u2018\u2019 there.`, `id,note\n1,"""" quoted`, "Visitors sign in at the front desk."].map((text) => ({ id: sha(text), text }));
    const milvus = fakeMilvus({ knowledge_m: [holding, ...others] });
    await heldStoredPurge({ knowledge: (holds) => knowledgeMilvus({ send: milvus.send }).removeHeld!(holds) })();
    expect(milvus.collections.knowledge_m!.map(({ id }) => id)).toEqual(others.map(({ id }) => id));
  });
});
