// A value the server holds (a Vault password, a one-time code: shared/redact.ts) never leaves Node through the agent
// platform's models: the catalog search index (analytics/value-index.ts), the glossary index (semantic/retrieval.ts), the
// glossary's embedder and the chat model client (analytics/ollama.ts). Each test holds a value, before or while texts are
// sent, and reads what reached the fake model and the in-memory vector store; with nothing held, the requests are those
// sent before (the other suites of these files hold that, and the byte-for-byte checks below).
import { createHash } from "node:crypto";

import { afterEach, describe, expect, it } from "vitest";

import type { SqlMappingDefinition } from "../../shared/agent-platform.ts";
import { addHeldSecretScrubber, HELD_SECRET_MASK } from "../../shared/redact.ts";
import { SecretVault } from "../secret-vault.ts";
import { createAnalytics } from "./analytics/answers.ts";
import { createMetadataAgent } from "./analytics/metadata-agent.ts";
import { createAudit } from "./audit.ts";
import { ollamaEmbedder, ollamaJsonModel, type JsonModel } from "./analytics/ollama.ts";
import { planWithSimilarity } from "./analytics/similarity.ts";
import { CATALOG_COLLECTION_PREFIX, spellingRelative } from "./analytics/value-index.ts";
import { createInterpreter } from "./semantic/interpret.ts";
import { validatePlan } from "./analytics/planner.ts";
import { INDEX_MAX_ATTEMPTS } from "./semantic/retrieval.ts";
import { heldCollapsed, heldInId, heldStems, heldWords, scrubTyped, scrubTypedTogether } from "./held-spellings.ts";
import { callTool, platformFixture, turnOf, unscoped } from "./platform.testkit.ts";
import { PlatformError } from "./principal.ts";
import { memoryVectorStore } from "./vector-store.testkit.ts";
import { collectionFor, createMilvusVectorStore } from "./vector-store.ts";

const NOW = Date.UTC(2026, 10, 17, 6, 0, 0);
const STAFF = "dbo.vw_Staff";
const EMBED_MODEL = "qwen3-embedding:0.6b";

const removals: Array<() => void> = [];
afterEach(() => { while (removals.length) removals.pop()!(); });
/** Holds these values from now on, as the Vault does: each is masked wherever a redaction runs. */
const hold = (...values: string[]) => {
  let generation = 1;
  const remove = addHeldSecretScrubber((text) => values.reduce((out, value) => out.split(value).join(HELD_SECRET_MASK), text), () => ({ generation, holds: true }));
  removals.push(remove);
  return () => { generation += 1; remove(); };
};
/** A scrubber that holds nothing: what is sent must be exactly what is sent with none. */
const holdNothing = () => removals.push(addHeldSecretScrubber((text) => text, () => ({ generation: 1, holds: false })));

// ---- The catalog search index ----

const wards = Array.from({ length: 40 }, (_, at) => `Ward ${String(at).padStart(2, "0")}`);
const definition: SqlMappingDefinition = {
  domain: "Clinic",
  objects: [{ name: STAFF, description: "One row per staff account", columns: [
    { name: "StaffKey", description: "", role: "identifier" }, { name: "UserRole", description: "What the account may do", role: "dimension" },
    { name: "Department", description: "", role: "dimension" },
  ] }],
  entities: [], relationships: [], definitions: [], statusMappings: [], templates: [],
  metrics: [{ id: "staff", name: "Staff", description: "Every staff account", object: STAFF, aggregation: "count", synonyms: ["users", "accounts"] }],
  values: [
    { id: "role_administrator", object: STAFF, column: "UserRole", canonical: "Administrator", aliases: [] },
    { id: "dept_pediatrics", object: STAFF, column: "Department", canonical: "Pediatrics", aliases: [] },
  ],
};
const IDEAS = [["admin"], ["kids", "pediatric"]];
const own = (text: string) => { const hash = createHash("sha256").update(text).digest(); return Array.from({ length: 24 }, (_, at) => (hash[at]! / 255 - 0.5) * 0.12); };
const vectorOf = (text: string) => [...IDEAS.map((ideas) => ideas.some((idea) => text.toLowerCase().includes(idea)) ? 1 : 0), ...own(text)];
/** The catalog index keeps a vector under the first 40 hex digits of its text's SHA-256. */
const catalogHash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 40);

function catalogSetup(options: { values?: SqlMappingDefinition["values"]; chat?: boolean; definition?: Partial<SqlMappingDefinition>; rows?: unknown[][]; jsonModel?: JsonModel } = {}) {
  const embedded: string[][] = [];
  const chats: string[] = [];
  const hooks: { onEmbed?: (input: string[]) => void } = {};
  const send: typeof fetch = async (url, init) => {
    if (String(url).endsWith("/api/chat")) { chats.push(String(init?.body)); return new Response("{}", { status: 500 }); }
    if (!String(url).endsWith("/api/embed")) throw new Error(`unexpected request to ${String(url)}`);
    const body = JSON.parse(String(init?.body)) as { input: string[] };
    embedded.push(body.input);
    hooks.onEmbed?.(body.input);
    return Response.json({ embeddings: body.input.map(vectorOf) });
  };
  const vectors = memoryVectorStore();
  /** The entries each Milvus search was cut to. */
  const searched: string[][] = [];
  const search = vectors.search.bind(vectors);
  vectors.search = async (collection, query) => { searched.push([...query.entries ?? []]); return search(collection, query); };
  const fixture = platformFixture({ now: () => NOW, fetch: send, vectorStore: vectors, ...(options.jsonModel ? { jsonModel: options.jsonModel } : {}), answer: () => ({ columns: options.rows ? ["Department", "value"] : ["value"], rows: options.rows ?? [[4]], truncated: false }) });
  const { platform, people } = fixture;
  const connector = platform.sql.saveConnector({ name: "Clinic", host: "sql.clinic.test", database: "Clinic", username: "reader", password: "x" }, people.admin);
  const draft = platform.sql.saveMappingSet({ connectorId: connector.id, name: "Staff", definition: { ...definition, values: options.values ?? definition.values, ...options.definition }, audience: { everyone: true, teams: [], people: [] } }, people.admin);
  platform.sql.approveMappingSet(draft.id, people.admin);
  platform.analyticsSettings.save({ ollamaUrl: "http://127.0.0.1:11434", model: options.chat ? "qwen2.5:7b-instruct" : "", planner: options.chat ? "ollama" : "deterministic", timeoutMs: 10_000, embeddingModel: EMBED_MODEL }, people.admin);
  fixture.publish("staff-bot", (config) => {
    config.access.everyone = true;
    Object.assign(config.capabilities.sqlExecution, { enabled: true, connectorId: connector.id, mappingSetIds: [draft.id], allowedObjects: [STAFF] });
    config.capabilities.sqlKnowledge.enabled = false;
  }, "analytics");
  const ask = (question: string, conversationKey = "c1") => platform.analytics.ask({
    principal: people.alice, botId: "staff-bot", grants: platform.authorizer.grantsFor(people.alice, "staff-bot")!, question, conversationKey,
  });
  const storedHashes = () => new Set(unscoped(platform.db).all<{ text_hash: string }>("SELECT text_hash FROM catalog_vectors").map(({ text_hash }) => text_hash));
  const milvusEntries = () => new Set(vectors.rows().map(({ entry }) => entry));
  const build = () => platform.valueIndex.build(draft.id, people.admin);
  /** A search of the published catalog's own entries, as a question's leftover words make one. */
  const lookUp = (phrase: string) => {
    const set = platform.sql.approvedMappingSet(draft.id)!;
    return platform.valueIndex.search([phrase], [{ mappingSetId: set.id, version: set.version, name: set.name, definition: set.definition }]);
  };
  return { fixture, platform, people, connector, vectors, searched, embedded, chats, hooks, ask, build, lookUp, storedHashes, milvusEntries, sent: () => embedded.flat() };
}

describe("the catalog search index and held values", () => {
  it("never embeds or writes to Milvus an entry holding a held value, not even its hash, and indexes the rest", async () => {
    hold("Pediatrics");
    const { build, sent, storedHashes, milvusEntries } = catalogSetup();
    const result = await build();
    // Left out, not masked: a vector is kept under the hash of the text as it is.
    expect(sent().some((text) => text.includes("Pediatrics") || text.includes(HELD_SECRET_MASK))).toBe(false);
    expect(sent()).toContain("user role: Administrator");
    expect(result).toMatchObject({ entries: 5, embedded: 4 });
    expect(storedHashes().has(catalogHash("department: Pediatrics"))).toBe(false);
    expect(milvusEntries().has(catalogHash("department: Pediatrics"))).toBe(false);
    expect(milvusEntries().has(catalogHash("user role: Administrator"))).toBe(true);
  });

  it("answers a question without sending a held entry, or its hash, to the model or to Milvus", async () => {
    hold("Pediatrics");
    const { ask, sent, searched, milvusEntries } = catalogSetup();
    expect(await ask("How many admin staff?")).toMatchObject({ status: "answered", plan: { filters: [{ valueId: "role_administrator" }] } });
    expect(sent().some((text) => text.includes("Pediatrics"))).toBe(false);
    expect(searched.length).toBeGreaterThan(0);
    expect(searched.flat()).not.toContain(catalogHash("department: Pediatrics"));
    expect(searched.flat()).toContain(catalogHash("user role: Administrator"));
    expect(milvusEntries().has(catalogHash("department: Pediatrics"))).toBe(false);
  });

  it("never writes to Milvus again a vector kept from before its entry's value was held, by a build or by a question", async () => {
    const { build, ask, platform, vectors, milvusEntries, sent } = catalogSetup();
    await build();
    const pediatrics = catalogHash("department: Pediatrics");
    expect(milvusEntries().has(pediatrics)).toBe(true);
    // The collection is lost and every vector is to be written again from this database, without the model.
    await vectors.clear(collectionFor(CATALOG_COLLECTION_PREFIX, EMBED_MODEL), platform.db.workspaceId, "catalog");
    expect(milvusEntries().size).toBe(0);
    expect(platform.valueIndex.resync()).toBe(5);
    hold("Pediatrics");
    const before = sent().length;
    await ask("How many admin staff?");
    expect(milvusEntries().has(pediatrics)).toBe(false);
    await build();
    expect(milvusEntries().has(pediatrics)).toBe(false);
    expect(milvusEntries().has(catalogHash("user role: Administrator"))).toBe(true);
    expect(sent().slice(before).some((text) => text.includes("Pediatrics"))).toBe(false);
  });

  it("leaves out of a later batch an entry whose value was held while an earlier batch was sent", async () => {
    const { build, sent, hooks, storedHashes, milvusEntries } = catalogSetup({ values: wards.map((ward, at) => ({ id: `ward_${at}`, object: STAFF, column: "Department", canonical: ward, aliases: [] })) });
    hooks.onEmbed = () => { if (!removals.length) hold("Ward 39"); };
    await build();
    expect(sent()).toContain("department: Ward 00");
    expect(sent().some((text) => text.includes("Ward 39"))).toBe(false);
    expect(storedHashes().has(catalogHash("department: Ward 39"))).toBe(false);
    expect(milvusEntries().has(catalogHash("department: Ward 39"))).toBe(false);
    expect(storedHashes().has(catalogHash("department: Ward 38"))).toBe(true);
  });

  it("does not store the vector of an entry whose value was held while its own batch was being embedded", async () => {
    const { build, sent, hooks, storedHashes, milvusEntries } = catalogSetup();
    hooks.onEmbed = () => { if (!removals.length) hold("Pediatrics"); };
    await build();
    // It was sent while nothing held it; nothing made from it is kept, here or in Milvus.
    expect(sent()).toContain("department: Pediatrics");
    expect(storedHashes().has(catalogHash("department: Pediatrics"))).toBe(false);
    expect(milvusEntries().has(catalogHash("department: Pediatrics"))).toBe(false);
    expect(storedHashes().has(catalogHash("user role: Administrator"))).toBe(true);
  });

  it("masks a held word of a question before embedding it, and embeds no phrase that is only held words", async () => {
    hold("zq7wxpass");
    const { ask, sent } = catalogSetup();
    // The other words of the phrase are still read by meaning: Administrator is offered as a choice (as it is for the
    // phrase as typed, which is no spelling relative of it). A masked phrase may match differently from the one typed.
    const answer = await ask("How many zq7wxpass admin staff?");
    expect(sent().some((text) => /zq7wxpass/iu.test(text))).toBe(false);
    expect(sent().filter((text) => text.startsWith("Instruct:"))).toEqual([expect.stringMatching(/Query: •••••• admin$/u)]);
    expect(answer.status).toBe("clarify");
    expect(JSON.stringify(answer)).toContain("Administrator");
    const before = sent().length;
    expect(await ask("How many zq7wxpass staff?", "c2")).toMatchObject({ status: "answered", plan: { filters: [] } });
    expect(sent().slice(before).filter((text) => text.startsWith("Instruct:"))).toEqual([]);
  });

  it("embeds no part of a phrase that a value the model's instruction runs into was masked inside (CONTINUE C4)", async () => {
    // "ery: admini" runs from the instruction into the phrase; "inist" is masked first and hides the rest of it.
    const held = ["ery: admini", "inist"];
    removals.push(addHeldSecretScrubber((text) => held.reduce((out, value) => out.split(value).join(HELD_SECRET_MASK), text),
      () => ({ generation: 1, holds: true, forms: held }), () => ({ forms: held })));
    const { build, lookUp, sent } = catalogSetup();
    await build();
    await lookUp("administrator");
    expect(sent().filter((text) => text.includes("Query: "))).toEqual([]);
  });

  it("does not use or keep the vector of a phrase that became held while it was being embedded", async () => {
    const { ask, sent, hooks, vectors: memory } = catalogSetup();
    hooks.onEmbed = (input) => { if (input.some((text) => text.includes("Query: kids")) && !removals.length) hold("kids"); };
    await ask("How many kids staff?");
    const searches = memory.state.calls.search;
    expect(sent().filter((text) => text.includes("Query: kids"))).toHaveLength(1);
    // Asked again while held: not embedded again (no cached vector of it is used), and Milvus is not asked for it.
    await ask("How many kids staff?", "c2");
    expect(sent().filter((text) => text.includes("kids"))).toHaveLength(1);
    expect(memory.state.calls.search).toBe(searches);
    expect(searches).toBe(0);
  });

  it("masks a held value in every prompt the analytics planner sends to the chat model", async () => {
    hold("zq7wxpass");
    const { ask, chats } = catalogSetup({ chat: true });
    await ask("How many zq7wxpass staff?");
    expect(chats.length).toBeGreaterThan(0);
    expect(chats.join("\n")).not.toMatch(/zq7wxpass/iu);
  });
});

// ---- The glossary index ----

const MODEL_COLLECTION = "semantic_glossary_qwen3_embedding_0_6b";
const SECRET = "Zq7wXpass";
const LIFT = { key: "completed_lift", name: "Completed lift", description: "A 0 to 1 change of State for one LatchID.", synonyms: ["lift count"] };
const WIFI = { key: "guest_wifi", name: "Guest wifi", description: `The guest wifi password is ${SECRET}.`, synonyms: ["wifi"] };

function glossarySetup() {
  const calls: string[][] = [];
  const hooks: { onEmbed?: (input: string[]) => void } = {};
  const lifting = (text: string) => /lift|latch|go up/iu.test(text) ? [1, 0.05, 0] : [0, 0.05, 1];
  const send = (async (url: string | URL | Request, init?: RequestInit) => {
    if (!String(url).endsWith("/api/embed")) throw new Error(`unexpected request to ${String(url)}`);
    const body = JSON.parse(String(init?.body)) as { input: string[] };
    calls.push(body.input);
    hooks.onEmbed?.(body.input);
    return Response.json({ embeddings: body.input.map(lifting) });
  }) as typeof fetch;
  const clock = { now: NOW };
  const vectors = memoryVectorStore();
  const fixture = platformFixture({ now: () => clock.now, fetch: send, vectorStore: vectors });
  const { platform, people } = fixture;
  platform.analyticsSettings.save({ ollamaUrl: "http://127.0.0.1:11434", model: "", planner: "deterministic", timeoutMs: 10_000, embeddingModel: EMBED_MODEL }, people.admin);
  const { semantic } = platform;
  const approve = async (body: Record<string, unknown>) => {
    const proposed = semantic.propose("concept", body, people.admin, { submit: true });
    return (await semantic.decideDefinition(proposed.id, proposed.version, true, people.admin)).definition;
  };
  const embeddings = () => unscoped(platform.db).all<{ title: string; embedding: Uint8Array | null; vector_hash: string | null }>("SELECT title, embedding, vector_hash FROM semantic_index ORDER BY title");
  return { fixture, platform, people, semantic, vectors, calls, hooks, clock, approve, embeddings, sent: () => calls.flat() };
}

describe("the glossary index and held values", () => {
  it("never embeds or writes to Milvus an entry holding a held value, says why, and indexes it once the value is no longer held", async () => {
    const release = hold(SECRET);
    const { semantic, vectors, approve, sent, embeddings, clock, people } = glossarySetup();
    const wifi = await approve(WIFI);
    const lift = await approve(LIFT);
    expect(await semantic.index.sync()).toMatchObject({ completed: 1, retryable: 1 });
    // Left out, not masked: the vector is kept under the hash of the text as it is.
    expect(sent()).toEqual(["Completed lift. A 0 to 1 change of State for one LatchID."]);
    expect(vectors.rows(MODEL_COLLECTION).map(({ ref }) => ref)).toEqual([lift.id]);
    expect(embeddings().find(({ title }) => title === "Guest wifi")).toMatchObject({ embedding: null, vector_hash: null });
    expect(semantic.index.jobs()).toEqual([expect.objectContaining({ docId: `def:${wifi.id}`, state: "retryable", error: expect.stringContaining("keeps secret") })]);
    expect(semantic.index.jobs()[0]!.error).not.toContain(SECRET);
    // Still found by its words.
    expect((await semantic.resolve("guest wifi", people.alice)).hits[0]).toMatchObject({ title: "Guest wifi", how: "exact" });
    release();
    clock.now += 60_000;
    expect(await semantic.index.sync()).toMatchObject({ completed: 1, retryable: 0 });
    expect(vectors.rows(MODEL_COLLECTION).map(({ ref }) => ref).sort()).toEqual([lift.id, wifi.id].sort());
  });

  it("stores nothing of an entry whose value was held while its batch was being embedded", async () => {
    const { semantic, vectors, approve, sent, hooks, embeddings } = glossarySetup();
    await approve(WIFI);
    hooks.onEmbed = () => { if (!removals.length) hold(SECRET); };
    expect(await semantic.index.sync()).toMatchObject({ completed: 0, retryable: 1 });
    expect(sent().join("\n")).toContain(SECRET);
    expect(vectors.rows(MODEL_COLLECTION)).toEqual([]);
    expect(vectors.state.calls.upsert).toBe(0);
    expect(embeddings()[0]).toMatchObject({ embedding: null, vector_hash: null });
  });

  it("never embeds an entry kept embedded from before the value was held", async () => {
    const { semantic, vectors, approve, platform } = glossarySetup();
    const wifi = await approve(WIFI);
    await semantic.index.sync();
    expect(vectors.rows(MODEL_COLLECTION)).toHaveLength(1);
    // The collection is lost; the vector kept beside the text would refill it without the model, but the value is held now.
    await vectors.clear(MODEL_COLLECTION, platform.db.workspaceId, "glossary");
    hold(SECRET);
    await semantic.index.repair();
    expect(await semantic.index.sync({ force: true })).toMatchObject({ completed: 0, retryable: 1 });
    expect(vectors.rows(MODEL_COLLECTION)).toEqual([]);
    expect(semantic.index.jobs()[0]).toMatchObject({ docId: `def:${wifi.id}` });
  });

  it("masks a held value in a question before embedding it", async () => {
    const { semantic, approve, sent, people } = glossarySetup();
    await approve(LIFT);
    await semantic.index.sync();
    hold(SECRET);
    const { hits } = await semantic.resolve(`how often did the latches go up for ${SECRET}`, people.alice);
    const query = sent().at(-1)!;
    expect(query).toMatch(/Query: how often did the latches go up for ••••••$/u);
    expect(sent().join("\n")).not.toContain(SECRET);
    // A masked question may match differently; here the rest of it still finds the entry by meaning.
    expect(hits).toEqual([expect.objectContaining({ title: "Completed lift", how: "vector" })]);
  });

  it("does not use or keep the vector of a question that became held while it was being embedded", async () => {
    const { semantic, approve, sent, people, hooks, vectors } = glossarySetup();
    await approve(LIFT);
    await semantic.index.sync();
    const question = "how often did the latches go up";
    hooks.onEmbed = (input) => { if (input.some((text) => text.includes("Query:")) && !removals.length) hold("latches"); };
    const searches = vectors.state.calls.search;
    expect((await semantic.resolve(question, people.alice)).hits.filter(({ how }) => how === "vector")).toEqual([]);
    expect(vectors.state.calls.search).toBe(searches);
    // Asked again: the vector from before is not reused; the question is masked and embedded again.
    await semantic.resolve(question, people.alice);
    expect(sent().filter((text) => text.includes("Query:")).at(-1)).toMatch(/Query: how often did the •••••• go up$/u);
  });

  it("never embeds a document passage holding a held value", async () => {
    hold(SECRET);
    const { semantic, approve, sent, people, vectors } = glossarySetup();
    await approve(LIFT);
    semantic.addDocument({ title: "Front desk", text: `Visitors ask for the wifi.\n\nThe guest wifi password is ${SECRET}.`, source: "desk.md", version: "1" }, people.admin);
    await semantic.index.sync();
    expect(sent().join("\n")).not.toContain(SECRET);
    expect(vectors.rows(MODEL_COLLECTION).filter(({ kind }) => kind === "document")).toEqual([]);
  });
});

// ---- The model clients themselves, at the point of sending ----

describe("the platform's model clients and held values", () => {
  const settings = { ollamaUrl: "http://127.0.0.1:11434", embeddingModel: EMBED_MODEL };

  it("masks a held value in what the glossary embedder sends, before the text is cut to length, and sends the same bytes when nothing is held", async () => {
    const bodies: string[] = [];
    const embed = ollamaEmbedder(() => settings, async (_url, init) => { bodies.push(String(init?.body)); return Response.json({ embeddings: [[1, 0]] }); });
    await embed([`Glossary: the wifi password is ${SECRET}`], "passage");
    await embed([`${"x".repeat(1_995)}${SECRET}`], "query");
    holdNothing();
    await embed([`Glossary: the wifi password is ${SECRET}`], "passage");
    expect(bodies[2]).toBe(bodies[0]);
    hold(SECRET);
    await embed([`Glossary: the wifi password is ${SECRET}`], "passage");
    await embed([`${"x".repeat(1_995)}${SECRET}`], "query");
    expect(bodies[3]).toContain("Glossary: the wifi password is ••••••");
    expect(bodies.slice(3).join("")).not.toContain(SECRET.slice(0, 5));
  });

  const reply = (content: string) => new Response(JSON.stringify({ model: "qwen2.5:7b-instruct", message: { content }, done_reason: "stop", prompt_eval_count: 10, eval_count: 5 }), { status: 200 });
  const chatSettings = { ollamaUrl: "http://127.0.0.1:11434", model: "qwen2.5:7b-instruct", timeoutMs: 10_000 };
  const call = (user: string) => ({
    system: `Never say ${SECRET}.`, user, format: { type: "object", properties: { pick: { type: "string", enum: ["Administrator", SECRET] } } },
    parse: (value: unknown) => { if (!(value as { ok?: unknown }).ok) throw new Error(`Expected ok, not ${SECRET}`); return value; },
  });

  it("masks a held value in every message and the schema it sends, on the retry too, and sends the same bytes when nothing is held", async () => {
    const bodies: string[] = [];
    let replies = 0;
    const send = (async (_url: string | URL | Request, init?: RequestInit) => { bodies.push(String(init!.body)); return reply(replies++ % 2 ? "{\"ok\":true}" : `{"said":"${SECRET}"}`); }) as typeof fetch;
    await ollamaJsonModel(chatSettings, send)(call(`The question: how many ${SECRET} staff?`));
    holdNothing();
    await ollamaJsonModel(chatSettings, send)(call(`The question: how many ${SECRET} staff?`));
    expect(bodies.slice(2)).toEqual(bodies.slice(0, 2));
    hold(SECRET);
    await ollamaJsonModel(chatSettings, send)(call(`The question: how many ${SECRET} staff?`));
    expect(bodies).toHaveLength(6);
    // The retry carries the model's previous reply and the parse error, both holding the value: masked as well.
    expect(bodies.slice(4).join("")).not.toContain(SECRET);
    expect(JSON.parse(bodies[4]!)).toMatchObject({ messages: [{ content: "Never say ••••••." }, { content: "The question: how many •••••• staff?" }], format: { properties: { pick: { enum: ["Administrator", "••••••"] } } } });
  });

  it("refuses to send a prompt holding a held value in escaped form, and sends one that only looks escaped", async () => {
    const quoted = "pa\"ss\\word";
    hold(quoted);
    let sent = 0;
    const send = (async () => { sent++; return reply("{\"ok\":true}"); }) as typeof fetch;
    const refused = ollamaJsonModel(chatSettings, send)({ ...call(JSON.stringify({ question: `the code is ${quoted}` })), system: "s", format: {} });
    await expect(refused).rejects.toMatchObject({ category: "held", status: 422 });
    expect(sent).toBe(0);
    await ollamaJsonModel(chatSettings, send)({ ...call(JSON.stringify({ question: "a \"quoted\" word" })), system: "s", format: {} });
    expect(sent).toBe(1);
  });
});

// ---- Text cut, respelled or derived before it is checked ----

/** A made-up held value with capitals and a digit, so a lower-cased or split spelling of it differs from it. */
const WORD = "Zq7HeldPassw0rd";
/** Any part of it long enough to name it, in any case. */
const PART = /zq7h/iu;
/** A text whose first `keep` characters end exactly at `limit`, followed by the rest of the value. */
const across = (limit: number, keep = 8, before = "") => `${before}${"d".repeat(limit - before.length - keep)}${WORD}`;

describe("catalog entries made from a held value", () => {
  const value = (canonical: string, aliases: string[] = []) => ({ id: "v1", object: STAFF, column: "Department", canonical, aliases });
  const cases: Array<{ name: string; held: string; definition: Partial<SqlMappingDefinition>; never: RegExp }> = [
    { name: "a value whose underscores are shown as spaces", held: "Blue_Sky_42", definition: { values: [value("Blue_Sky_42")] }, never: /blue.?sky/iu },
    { name: "an alias cut at the entry's length", held: WORD, definition: { values: [value("Cardiology", [...Array.from({ length: 7 }, (_, at) => `${"a".repeat(48)}${at}b`), WORD])] }, never: PART },
    { name: "a metric's description cut at the entry's length", held: WORD,
      definition: { metrics: [{ id: "staff", name: "Staff", description: across(400 - "metric: Staff. ".length), object: STAFF, aggregation: "count" }] }, never: PART },
    { name: "a column's name split into words", held: "Zq7Held_Pass",
      definition: { objects: [{ name: STAFF, description: "", columns: [...definition.objects[0]!.columns, { name: "Zq7Held_Pass", description: "", role: "dimension" }] }] }, never: /zq7/iu },
  ];

  it.each(cases)("neither embeds nor indexes $name", async ({ held, definition: changed, never }) => {
    hold(held);
    const { build, lookUp, sent, storedHashes, milvusEntries, searched } = catalogSetup({ definition: changed });
    await build();
    await lookUp("admin");
    expect(sent().filter((text) => never.test(text))).toEqual([]);
    // Every entry stored, written to Milvus and searched is one of a text that was sent.
    const kept = new Set(sent().map(catalogHash));
    for (const hash of [...storedHashes(), ...milvusEntries(), ...searched.flat()]) expect(kept.has(hash)).toBe(true);
    expect(kept.size).toBeGreaterThan(1);
  });

  it("masks a held value in a phrase before cutting the phrase", async () => {
    hold(WORD);
    const { build, lookUp, sent } = catalogSetup();
    await build();
    await lookUp(across(120, 8, "x ".repeat(50)));
    expect(sent().filter((text) => PART.test(text))).toEqual([]);
    expect(sent().some((text) => text.startsWith("Instruct:") && text.includes("x x"))).toBe(true);
  });

  it("does not cut a Milvus search to an entry held while the question was being embedded", async () => {
    const { build, lookUp, searched, hooks } = catalogSetup();
    await build();
    hooks.onEmbed = (input) => { if (input.some((text) => text.startsWith("Instruct:")) && !removals.length) hold("Pediatrics"); };
    await lookUp("kids");
    expect(searched.flat()).toContain(catalogHash("user role: Administrator"));
    expect(searched.flat()).not.toContain(catalogHash("department: Pediatrics"));
  });
});

describe("with nothing held", () => {
  it("builds the catalog index with the same requests and rows as with no scrubber at all", async () => {
    const rows = (setup: ReturnType<typeof catalogSetup>) => unscoped(setup.platform.db).all("SELECT model, text_hash, dims, hex(embedding) AS vector, synced FROM catalog_vectors ORDER BY text_hash");
    const bare = catalogSetup();
    await bare.build();
    holdNothing();
    const registered = catalogSetup();
    await registered.build();
    expect(registered.embedded).toEqual(bare.embedded);
    expect(rows(registered)).toEqual(rows(bare));
    expect(registered.vectors.rows()).toEqual(bare.vectors.rows());
  });
});

describe("a question holding a held value", () => {
  it("is masked before any word of it is respelled for the embedder", async () => {
    hold("Bluesky42X");
    const { ask, build, sent } = catalogSetup();
    await build();
    await ask("How many admin staff in Bluesky42X?");
    expect(sent().filter((text) => /bluesky/iu.test(text))).toEqual([]);
    // The words beside it are still read by meaning.
    expect(sent().some((text) => /Query: admin/u.test(text))).toBe(true);
  });

  it("is masked before the chat planner is shown it or the words it does not know", async () => {
    hold(WORD);
    const { ask, chats } = catalogSetup({ chat: true });
    await ask(`How many staff with login ${WORD}?`);
    expect(chats.length).toBeGreaterThan(0);
    expect(chats.filter((body) => /zq7h|passw0rd/iu.test(body))).toEqual([]);
    expect(chats.join("")).toContain("login");
  });

  it("is masked before it is cut to length, by the platform's analytics graph", async () => {
    hold(WORD);
    const { ask, chats } = catalogSetup({ chat: true });
    await ask(across(1000, 8, "How many staff? "));
    expect(chats.length).toBeGreaterThan(0);
    expect(chats.filter((body) => PART.test(body))).toEqual([]);
  });

  /** A model that answers "no metric fits", keeping the prompts it was given. */
  const noMetric = (prompts: string[]) => (async (call: { user: string; parse: (input: unknown) => unknown }) => {
    prompts.push(call.user);
    return { value: call.parse({ metric: "", valueIds: [], timePreset: "none", from: "", to: "", groupBy: "", series: "none", clarification: "" }), model: "m", attempts: 1 };
  }) as unknown as JsonModel;
  const catalog = (changed: Partial<SqlMappingDefinition> = {}) => ({ mappingSetId: "ms", version: 1, name: "Staff", definition: { ...definition, ...changed } });

  it("is masked before it is cut to length, by the straight ask", async () => {
    hold(WORD);
    const prompts: string[] = [];
    const analytics = createAnalytics({
      platform: { workspaceId: "ws", all: () => [{ name: "model" }, { name: "prompt_version" }], run: () => ({ changes: 0, lastInsertRowid: 0 }), get: () => undefined } as never,
      audit: { record: () => undefined } as never, sql: { approvedMappingSet: () => ({ id: "ms", version: 1, name: "Staff", definition }) } as never,
      settings: { get: () => ({ ollamaUrl: "", model: "m", planner: "ollama", timeoutMs: 5_000 }) } as never, model: () => noMetric(prompts),
    });
    await analytics.ask({ principal: { workspaceId: "ws", kind: "person", id: "p", email: null, admin: false }, botId: "b", conversationKey: "c",
      grants: { sql: { mappingSetIds: ["ms"], allowedObjects: [STAFF], maxRows: 10 } } as never, question: across(1000, 8, "How many staff? ") });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toMatch(PART);
  });

  it("is masked for the planner and the search of a value held after the question was taken in", async () => {
    hold("Bluesky42X");
    const prompts: string[] = [];
    const phrases: string[] = [];
    await planWithSimilarity({
      question: "How many admin staff in Bluesky42X?", catalogs: [catalog()], previous: null, now: NOW, mode: "ollama", model: noMetric(prompts),
      index: { search: async (asked) => { phrases.push(...asked); return { matches: [], vectors: "off", model: null }; }, suggest: () => undefined },
    });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toMatch(/bluesky/iu);
    expect(phrases.join("|")).not.toMatch(/bluesky/iu);
    expect(phrases.join("|")).toContain("admin");
    // A phrase that was only the held value is not searched at all.
    phrases.length = 0;
    await planWithSimilarity({
      question: "How many staff in Bluesky42X?", catalogs: [catalog()], previous: null, now: NOW, mode: "deterministic", model: null,
      index: { search: async (asked) => { phrases.push(...asked); return { matches: [], vectors: "off", model: null }; }, suggest: () => undefined },
    });
    expect(phrases).toEqual([]);
  });

  it("keeps a value held since the question was planned out of what the data team is asked about", async () => {
    const { platform, ask, hooks } = catalogSetup();
    hooks.onEmbed = (input) => { if (input.some((text) => text.includes("Query: bluesky42x")) && !removals.length) hold("Bluesky42X"); };
    await ask("How many frobnicators in Bluesky42X?");
    expect(removals).toHaveLength(1);
    const asked = platform.semantic.clarifications.list();
    expect(asked.map(({ subject }) => subject)).toEqual(["frobnicators"]);
    expect(JSON.stringify(asked.map(({ subject, question }) => [subject, question]))).not.toMatch(/bluesky/iu);
  });

  it("masks the reason a plan was refused before cutting it for the planner", async () => {
    const prompts: string[] = [];
    const model = (async (call: { user: string; parse: (input: unknown) => unknown }) => {
      prompts.push(call.user);
      return { value: call.parse({ metric: "0/staff", valueIds: [], timePreset: "none", from: "", to: "", groupBy: "", series: "none", clarification: "" }), model: "m", attempts: 1 };
    }) as unknown as JsonModel;
    const { platform, ask } = catalogSetup({ chat: true, jsonModel: model });
    platform.sql.checkCompiled = () => ({ ok: false, reason: across(300) });
    hold(WORD);
    await ask("How many staff?");
    expect(prompts.length).toBeGreaterThan(1);
    expect(prompts[1]).toContain("yourPreviousPlanWasRefused");
    expect(prompts.filter((prompt) => PART.test(prompt))).toEqual([]);
  });

  it("does not read a phrase beside a held value as a spelling of a catalog value", async () => {
    expect(spellingRelative("admin", ["Administrator"])).toBe(true);
    expect(spellingRelative(`${HELD_SECRET_MASK} admin`, ["Administrator"])).toBe(false);
  });

  it("shows the planner no entry whose id could spell a held value, nor a previous plan naming one", async () => {
    const changed = {
      values: [...definition.values!, { id: "department_zq7heldpassw0rd", object: STAFF, column: "Department", canonical: WORD, aliases: [] }],
      metrics: [...definition.metrics!, { id: "m_zq7heldmetric", name: "Zq7HeldMetric", description: "", object: STAFF, aggregation: "count" as const }],
    };
    const prompts: string[] = [];
    const plan = () => planWithSimilarity({
      question: "How many?", catalogs: [catalog(changed)], now: NOW, mode: "ollama", model: noMetric(prompts),
      previous: { mappingSetId: "ms", metric: "staff", filters: [{ valueId: "department_zq7heldpassw0rd" }], time: { preset: "all_time" } },
    });
    await plan();
    expect(prompts[0]).toContain("department_zq7heldpassw0rd");
    expect(prompts[0]).toContain("m_zq7heldmetric");
    hold(WORD, "Zq7HeldMetric");
    await plan();
    expect(prompts[1]).not.toMatch(PART);
    expect(prompts[1]).toContain("role_administrator");
    expect(prompts[1]).toContain("0/staff");
  });

  it("keeps the words of a plan made before a value was held out of the glossary search", async () => {
    const { platform, people, ask, sent, hooks } = catalogSetup();
    const proposed = platform.semantic.propose("concept", LIFT, people.admin, { submit: true });
    await platform.semantic.decideDefinition(proposed.id, proposed.version, true, people.admin);
    await platform.semantic.index.sync();
    // Held while the catalog search embedded the question's leftover word: the plan already carries it, respelled.
    hooks.onEmbed = (input) => { if (input.some((text) => text.includes("Query: bluesky42x")) && !removals.length) hold("Bluesky42X"); };
    await ask("How many staff in Bluesky42X?");
    expect(removals).toHaveLength(1);
    expect(sent().filter((text) => /bluesky/iu.test(text))).toHaveLength(1);
  });

  it("still takes the verdict on the answer it was given", async () => {
    hold(WORD);
    const { platform, people, ask } = catalogSetup();
    const question = `How many staff? ${WORD}`;
    const answer = await ask(question);
    expect(answer.status).toBe("answered");
    expect(platform.semantic.feedback({ queryId: answer.provenance!.queryId, question, verdict: "correct" }, people.alice)).toMatchObject({ status: "candidate" });
    // What the example keeps is the question as it was planned.
    expect(JSON.stringify(platform.semantic.index.examples())).not.toMatch(PART);
  });

  it("takes the verdict on an answer given before a value of the question was held", async () => {
    const { platform, people, ask } = catalogSetup();
    const question = `How many staff? ${WORD}`;
    const answer = await ask(question);
    hold(WORD);
    expect(platform.semantic.feedback({ queryId: answer.provenance!.queryId, question, verdict: "correct" }, people.alice)).toMatchObject({ status: "candidate" });
  });

  it("masks a held value in an answer's cell before cutting it", async () => {
    hold(WORD);
    const { ask } = catalogSetup({ rows: [[across(100), 4]] });
    const answer = await ask("How many staff by department?");
    expect(answer.status).toBe("answered");
    expect(answer.text).toContain("ddd");
    expect(answer.text).not.toMatch(PART);
  });
});

describe("glossary entries made from a held value", () => {
  it("leaves out an entry whose embedded text cuts a held value", async () => {
    hold(WORD);
    const { semantic, approve, sent, vectors } = glossarySetup();
    const long = await approve({ key: "long_thing", name: "Long thing", description: across(1000 - "Long thing. ".length), synonyms: [] });
    const lift = await approve(LIFT);
    expect(await semantic.index.sync()).toMatchObject({ completed: 1, retryable: 1 });
    expect(sent().filter((text) => PART.test(text))).toEqual([]);
    expect(vectors.rows(MODEL_COLLECTION).map(({ ref }) => ref)).toEqual([lift.id]);
    expect(semantic.index.jobs()).toEqual([expect.objectContaining({ docId: `def:${long.id}` })]);
  });

  const plan = { mappingSetId: "ms", metric: "staff", filters: [], time: { preset: "all_time" as const } };

  it("leaves out a verified example whose pattern respells a value held later", async () => {
    const { semantic, approve, sent, people } = glossarySetup();
    await approve(LIFT);
    // Longer than the title the entry keeps, so only the stems of its pattern hold the value there.
    semantic.index.recordExample({ question: `${"lifts ".repeat(40)}${WORD}`, plan, status: "verified" }, people.admin);
    hold(WORD);
    expect(await semantic.index.sync()).toMatchObject({ completed: 1, retryable: 1 });
    expect(sent().filter((text) => PART.test(text))).toEqual([]);
  });

  it("keeps a value held when an example is recorded out of its pattern and its question", async () => {
    hold(WORD);
    const { semantic, people, sent, platform } = glossarySetup();
    semantic.index.recordExample({ question: `completed lifts of ${WORD}`, plan, status: "verified" }, people.admin);
    semantic.index.recordExample({ question: across(300, 8, "completed lifts "), plan, status: "verified" }, people.admin);
    await semantic.index.sync();
    expect(sent().filter((text) => PART.test(text))).toEqual([]);
    expect(JSON.stringify(unscoped(platform.db).all("SELECT pattern, question FROM semantic_examples"))).not.toMatch(PART);
  });

  it("leaves out a blocked mapping whose key respells its concept's held name", async () => {
    const { platform, people, connector, sent } = catalogSetup();
    await platform.discovery.snapshot(connector.id, people.admin);
    const approve = async (kind: "concept" | "mapping", body: Record<string, unknown>) => {
      const proposed = platform.semantic.propose(kind, body, people.admin, { submit: true });
      if (proposed.status !== "blocked") await platform.semantic.decideDefinition(proposed.id, proposed.version, true, people.admin);
    };
    await approve("concept", { key: "zq7heldkey", name: "Zq7HeldKey", description: "A key.", synonyms: [] });
    await approve("mapping", { conceptKey: "zq7heldkey", connectorId: connector.id, object: "dbo.vw_DeliveryDaily", role: "measure", missing: "Nothing records it." });
    hold("Zq7HeldKey");
    await platform.semantic.index.sync();
    expect(sent().filter((text) => /zq7heldkey/iu.test(text))).toEqual([]);
  });

  const addDocument = (text: string, options: { title?: string; version?: string } = {}) => {
    const setup = glossarySetup();
    return { ...setup, add: () => setup.semantic.addDocument({ title: options.title ?? "Desk", text, source: "desk.md", version: options.version ?? "1" }, setup.people.admin) };
  };

  it("masks a document before splitting it into passages", async () => {
    hold(WORD);
    const { semantic, add, sent, platform } = addDocument(`${"w".repeat(792)}${WORD} and more words after it.`);
    add();
    await semantic.index.sync();
    expect(sent().filter((text) => /zq7h|passw0rd|ssw0rd/iu.test(text))).toEqual([]);
    expect(JSON.stringify(unscoped(platform.db).all("SELECT body FROM semantic_index"))).not.toMatch(/zq7h|ssw0rd/iu);
  });

  it("masks a document before collapsing its whitespace", async () => {
    hold("pass  word\n\nX9");
    const { semantic, add, sent, platform } = addDocument("The code is pass  word\n\nX9 today.");
    add();
    await semantic.index.sync();
    expect(sent().filter((text) => /pass|X9/u.test(text))).toEqual([]);
    expect(JSON.stringify(unscoped(platform.db).all("SELECT body FROM semantic_index"))).not.toMatch(/X9/u);
  });

  it("masks a document's title and version before cutting them", async () => {
    hold(WORD);
    const { semantic, add, sent, platform } = addDocument("Plain words.", { title: across(120), version: WORD });
    add();
    await semantic.index.sync();
    expect(sent().filter((text) => PART.test(text))).toEqual([]);
    expect(JSON.stringify(unscoped(platform.db).all("SELECT title FROM semantic_index"))).not.toMatch(PART);
  });

  it("embeds a passage holding the mask itself while nothing is held", async () => {
    const { semantic, add, sent } = addDocument(`A log line: ${HELD_SECRET_MASK}.`);
    add();
    holdNothing();
    expect(await semantic.index.sync()).toMatchObject({ completed: 1, retryable: 0 });
    expect(sent().join()).toContain(HELD_SECRET_MASK);
  });

  it.each([["before", 792], ["after", 797]])("leaves out both halves of a value held after its document was cut (%s the cut)", async (_side, at) => {
    const { semantic, add, sent, approve } = addDocument(`${"w".repeat(at)}${WORD} and more words after it.`);
    await approve(LIFT);
    add();
    hold(WORD);
    expect(await semantic.index.sync()).toMatchObject({ completed: 1, retryable: 2 });
    expect(sent().filter((text) => /zq7|passw0rd|ssw0rd/iu.test(text))).toEqual([]);
  });

  it("waits for a held value without using up attempts or reporting the index broken, and indexes it afterwards", async () => {
    const release = hold(SECRET);
    const { semantic, approve, clock, platform, vectors } = glossarySetup();
    await approve(WIFI);
    for (let pass = 0; pass < INDEX_MAX_ATTEMPTS + 2; pass++) {
      expect(await semantic.index.sync()).toMatchObject({ retryable: 1, failed: 0 });
      // Not asked for again at once.
      expect(await semantic.index.sync()).toMatchObject({ retryable: 0 });
      clock.now += 60_000;
    }
    expect(semantic.index.jobs()).toEqual([expect.objectContaining({ state: "retryable", attempts: 0 })]);
    expect(semantic.index.status()).toMatchObject({ failed: 0, retryable: 1, problem: null });
    expect(platform.audit.list({ action: "semantic.index.sync" })).toEqual([]);
    release();
    expect(await semantic.index.sync()).toMatchObject({ completed: 1 });
    expect(vectors.rows(MODEL_COLLECTION)).toHaveLength(1);
  });

  it("masks a held value in a looked-up word before cutting it", async () => {
    const { semantic, approve, sent, people } = glossarySetup();
    await approve(LIFT);
    await semantic.index.sync();
    hold(WORD);
    await semantic.resolve(across(500, 8, "how often did the latches go up "), people.alice);
    expect(sent().filter((text) => PART.test(text))).toEqual([]);
  });
});

describe("answers, questions for the data team and prompts holding a held value", () => {
  const context = {
    connectorId: "c", objects: [{ name: "dbo.vw_Lift", type: "view" as const, columns: [{ name: "State", type: "int" }] }],
    profiles: () => [], mapped: () => undefined, metrics: () => [],
  };
  const request = (changed: Record<string, unknown> = {}) => ({ ambiguityType: "unknown_term", subject: "lift", conceptKey: null, options: [], context: {}, ...changed }) as never;

  it("masks an explanation before it is tidied and cut, for the model and for what is proposed", async () => {
    hold(WORD, "pass  word\tX9");
    const prompts: string[] = [];
    const interpreter = createInterpreter({ model: () => (async (call: { user: string }) => { prompts.push(call.user); throw new Error("no model"); }) as unknown as JsonModel });
    await interpreter.read(request(), { kind: "definition", text: across(1500, 8, "Lifting pass  word\tX9 ") }, context);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toMatch(/zq7h|X9/iu);
    const drafted = await interpreter.read(request(), { kind: "definition", text: across(1000, 8, "Lifting pass  word\tX9 "), missingSource: across(500, 8, "none ") }, context);
    expect(drafted.drafts).toHaveLength(2);
    expect(JSON.stringify(drafted)).not.toMatch(/zq7h|X9/iu);
  });

  it("masks a list of codes before splitting it", async () => {
    hold("Zq7,HeldPw");
    const read = await createInterpreter({}).read(request({ ambiguityType: "coded_values", context: { object: "dbo.vw_Lift", column: "State", values: [{ value: "1", count: 2 }] } }),
      { kind: "definition", text: "1 = Zq7,HeldPw" }, context);
    expect(JSON.stringify(read)).not.toMatch(/zq7/iu);
  });

  it("masks a question for the data team before cutting its subject and the example asked", () => {
    hold(WORD);
    const { platform, people } = platformFixture();
    const { request: opened } = platform.semantic.clarifications.open({ subject: across(300), ambiguityType: "unknown_term", question: "What is it?", why: "Unknown.", askedQuestion: across(300) }, people.admin);
    expect(opened.subject).toContain("ddd");
    expect(JSON.stringify([opened.subject, opened.context])).not.toMatch(PART);
    // Asked again, the newest example is masked too.
    const again = platform.semantic.clarifications.open({ subject: across(300), ambiguityType: "unknown_term", question: "What is it?", why: "Unknown.", askedQuestion: across(300, 8, "again ") }, people.admin);
    expect(again.request.context.askedQuestions).toHaveLength(2);
    expect(JSON.stringify(again.request.context)).not.toMatch(PART);
  });

  it("masks two answers read together before cutting them", async () => {
    const { platform, people, connector, chats } = catalogSetup({ chat: true });
    await platform.discovery.snapshot(connector.id, people.admin);
    const { request: opened } = platform.semantic.clarifications.open({ subject: "lift", ambiguityType: "unknown_term", question: "What is a lift?", why: "Unknown.", context: { connectorId: connector.id } }, people.admin);
    // Mostly blank, so what lies at the 4,000th character of the two together is early in the tidied explanation.
    await platform.semantic.answer(opened.id, { kind: "definition", text: `a${" ".repeat(4000 - 8 - 3)}b` }, people.admin);
    hold(WORD);
    chats.length = 0;
    await platform.semantic.answer(opened.id, { kind: "definition", text: WORD }, people.admin);
    expect(chats.join("")).toContain("a b");
    expect(chats.filter((body) => PART.test(body))).toEqual([]);
  });

  it("masks the model's refused reply and the parse error before cutting them", async () => {
    hold(WORD);
    const bodies: string[] = [];
    const send = (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(String(init!.body));
      return Response.json({ message: { content: bodies.length === 1 ? JSON.stringify(across(2000 - 1)) : "{}" }, done_reason: "stop" });
    }) as typeof fetch;
    await ollamaJsonModel({ ollamaUrl: "http://127.0.0.1:11434", model: "m", timeoutMs: 10_000 }, send)({
      system: "s", user: "u", format: {}, parse: (value) => { if (bodies.length === 1) throw new Error(across(300)); return value; },
    });
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toContain("ddd");
    expect(bodies[1]).not.toMatch(PART);
  });

  it("masks profiled values and the model's descriptions before cutting them for the metadata agent", async () => {
    const columns = Array.from({ length: 11 }, (_, at) => ({ name: `Column${at}`, type: "nvarchar" }));
    const { platform, people, connector } = catalogSetup();
    const prompts: string[] = [];
    const { snapshot } = await platform.discovery.snapshot(connector.id, people.admin);
    const model = (async (call: { user: string; parse: (input: unknown) => unknown }) => {
      prompts.push(call.user);
      const asked = [...call.user.matchAll(/"name":"(Column\d+)"/gu)].map((match) => match[1]!);
      if (call.user.includes("Summarize this view.")) return { value: call.parse({}), model: "m", attempts: 1 };
      // Held once the model has described the columns: its words are cut again for the summary.
      if (prompts.length === 2) hold(WORD, "Wq9LaterValue");
      return { value: call.parse({ columns: asked.map((name) => ({ name, description: `${"d".repeat(112)}Wq9LaterValue` })) }), model: "m", attempts: 1 };
    }) as unknown as JsonModel;
    const profiles = [{ column: "Column0", type: "nvarchar", strategy: "categorical", reason: "", sampled: 1, topValues: [{ value: across(80), count: 1 }] }];
    const agent = createMetadataAgent({
      platform: platform.db, audit: platform.audit, sql: platform.sql, model: () => model,
      discovery: { get: () => ({ ...snapshot, objects: [{ name: STAFF, type: "view", columns }] }) } as never,
      profiler: { get: () => profiles } as never,
    });
    const remove = addHeldSecretScrubber((text) => text.split(WORD).join(HELD_SECRET_MASK), () => ({ generation: 1, holds: true }));
    removals.push(remove);
    await agent.propose(snapshot.id, STAFF, people.admin);
    expect(prompts.length).toBeGreaterThan(2);
    expect(prompts.filter((prompt) => PART.test(prompt))).toEqual([]);
    expect(prompts.at(-1)).not.toMatch(/Wq9L/u);
  });

  it("masks a remembered text before collapsing its whitespace", () => {
    hold("pass  word\tX9");
    const { platform, people } = platformFixture();
    const { record } = platform.memory.write({ principal: people.alice, botId: "b", policy: { type: "long_term", write: true, scopes: ["user"], collections: [], retentionDays: 0 } as never },
      { scope: "user", content: "The code is pass  word\tX9.", classification: "internal", provenance: {} });
    expect(record.content).toBe(`The code is ${HELD_SECRET_MASK}.`);
  });
});

// ---- What the earlier fixes left open (BLOCKERS 39 and 5f; the M-2 and M-3 rows) ----

/** Holds values as the server's scrubbers do: masked wherever they are, and listed (HeldSecretsState.forms). */
const holdListed = (...values: string[]) => {
  const remove = addHeldSecretScrubber((text) => values.reduce((out, value) => out.split(value).join(HELD_SECRET_MASK), text), () => ({ generation: 1, holds: true, forms: values }));
  removals.push(remove);
};
/** WORD as the platform's own code writes it: lower-cased, or split into words at its capitals. */
const RESPELLED = /zq7held|passw0rd/iu;

describe("audit rows and held values", () => {
  const details = (platform: ReturnType<typeof platformFixture>["platform"], action: string) => platform.audit.list({ action }).map(({ detail }) => JSON.stringify(detail));
  const ask = (subject: string) => ({ subject, ambiguityType: "unknown_term" as const, question: "What is it?", why: "Unknown." });

  it("masks an opened question's subject before cutting it for its audit row", () => {
    hold(WORD);
    const { platform, people } = platformFixture();
    platform.semantic.clarifications.open(ask(`the ${WORD} rate`), people.admin);
    platform.semantic.clarifications.open(ask(across(80)), people.admin);
    expect(details(platform, "semantic.clarification.open")).toHaveLength(2);
    expect(details(platform, "semantic.clarification.open").join()).not.toMatch(PART);
    expect(details(platform, "semantic.clarification.open").join()).toContain(`the ${HELD_SECRET_MASK} rate`);
  });

  it("masks an added document's version before cutting it for its audit row", () => {
    hold(WORD);
    const { platform, people } = platformFixture();
    platform.semantic.addDocument({ title: "Desk", text: "Plain words.", source: "a.md", version: `v ${WORD}` }, people.admin);
    platform.semantic.addDocument({ title: "Desk", text: "Plain words.", source: "b.md", version: across(40) }, people.admin);
    expect(details(platform, "semantic.document")).toHaveLength(2);
    expect(details(platform, "semantic.document").join()).not.toMatch(PART);
  });

  it("masks every text of any row's detail, here and on its way to the Python app's writer", () => {
    hold(WORD);
    const { platform } = platformFixture();
    const forwarded: unknown[] = [];
    const event = { actor: "system:test", action: "x.y", targetKind: "bot", targetId: "b", outcome: "allowed" as const, detail: { reason: `no ${WORD}`, list: [WORD], nested: { error: WORD }, rows: 3 } };
    platform.audit.record(event);
    createAudit({ ...platform.db, writer: "app" }, () => NOW, (row) => forwarded.push(row)).record(event);
    const masked = { reason: `no ${HELD_SECRET_MASK}`, list: [HELD_SECRET_MASK], nested: { error: HELD_SECRET_MASK }, rows: 3 };
    expect(platform.audit.list({ action: "x.y" })[0]!.detail).toEqual(masked);
    expect(forwarded).toMatchObject([{ detail: masked }]);
  });

  it("writes the same bytes, and forwards the same object, when nothing is held", () => {
    holdNothing();
    const { platform } = platformFixture();
    const forwarded: Array<{ detail: unknown }> = [];
    const detail = { b: "1", a: [new Date(NOW), undefined, 2, null], skipped: undefined };
    const event = { actor: "system:test", action: "x.y", targetKind: "bot", targetId: "b", outcome: "allowed" as const, detail };
    platform.audit.record(event);
    createAudit({ ...platform.db, writer: "app" }, () => NOW, (row) => forwarded.push(row)).record(event);
    expect(unscoped(platform.db).all("SELECT detail_json FROM audit_events WHERE action = 'x.y'")).toEqual([{ detail_json: JSON.stringify(detail) }]);
    expect(forwarded[0]!.detail).toBe(detail);
  });
});

describe("a refused plan and held values", () => {
  const catalogs = (values: SqlMappingDefinition["values"] = definition.values) => [{ mappingSetId: "ms", version: 1, name: "Staff", definition: { ...definition, values } }];
  const plan = (changed: Record<string, unknown>) => ({ mappingSetId: "ms", metric: "staff", filters: [], time: { preset: "all_time" as const }, ...changed }) as never;
  const refusals = () => [
    plan({ filters: [{ column: WORD, values: ["x"] }] }), plan({ groupBy: WORD }), plan({ filters: [{ valueId: "v_other" }] }),
    plan({ filters: [{ valueId: "department_zq7heldpassw0rd" }] }), plan({ metric: "m_zq7heldpassw0rd" }),
  ].flatMap((refused) => validatePlan(refused, catalogs([{ id: "v_other", object: "dbo.other", column: "C", canonical: WORD, aliases: [] }])));

  it("repeats nothing of a held value from the plan, however the plan's ids spell it", () => {
    holdListed(WORD);
    const errors = refusals();
    expect(errors).toHaveLength(5);
    expect(errors.filter((error) => RESPELLED.test(error))).toEqual([]);
    expect(errors[0]).toBe(`${HELD_SECRET_MASK} is not an approved column of ${STAFF}.`);
  });

  it("repeats nothing of a held value from an id parted anywhere, or spelled as the platform spells its ids", () => {
    holdListed(WORD, "Caf\u00e92024!", "Stra\u00dfe 77x");
    const ids = ["zq7_held_passw0rd", "x_zq7_held_passw0rd_y", "zq7_he_ld_pas_sw0rd", "zq7heldpassw0r_d", "v_z_q7heldpassw0rd", "cafe_2024", "department_cafe_2024", "caf_e2024", "stra_e_77x"];
    for (const id of ids) {
      expect(validatePlan(plan({ metric: id }), catalogs())).toEqual([`${HELD_SECRET_MASK} is not an approved metric of Staff.`]);
      expect(validatePlan(plan({ filters: [{ valueId: id }] }), catalogs())).toEqual([`${HELD_SECRET_MASK} is not an approved value.`]);
      expect(validatePlan(plan({ groupBy: id }), catalogs())).toEqual([`${HELD_SECRET_MASK} is not an approved column of ${STAFF}.`]);
    }
    // A column name may keep letters an id cannot: parted as one.
    for (const column of ["stra\u00dfe_77x", "STRA\u00dfE77X"]) {
      expect(validatePlan(plan({ groupBy: column }), catalogs())).toEqual([`${HELD_SECRET_MASK} is not an approved column of ${STAFF}.`]);
    }
    // Near a held value but not it: a part of one, one run into another word, another year.
    for (const id of ["zq7_held", "zq7_held_passw0r", "xzq7heldpassw0rd", "decafe_2024", "cafe_20245", "cafe_2023", "stra_e_78x"]) {
      expect(validatePlan(plan({ metric: id }), catalogs())).toEqual([`${id} is not an approved metric of Staff.`]);
    }
  });

  it("says what it said before when nothing is held, and names an id that holds no held value", () => {
    holdNothing();
    expect(refusals()).toEqual([
      `${WORD} is not an approved column of ${STAFF}.`, `${WORD} is not an approved column of ${STAFF}.`, `${WORD} belongs to dbo.other, not ${STAFF}.`,
      "department_zq7heldpassw0rd is not an approved value.", "m_zq7heldpassw0rd is not an approved metric of Staff.",
    ]);
    holdListed("Zq7OtherValue");
    expect(validatePlan(plan({ filters: [{ valueId: "department_zq7heldpassw0rd" }] }), catalogs())).toEqual(["department_zq7heldpassw0rd is not an approved value."]);
  });
});

describe("reasons and errors cut before they were masked", () => {
  const answering = (async (call: { parse: (input: unknown) => unknown }) =>
    ({ value: call.parse({ metric: "0/staff", valueIds: [], timePreset: "none", from: "", to: "", groupBy: "", series: "none", clarification: "" }), model: "m", attempts: 1 })) as unknown as JsonModel;
  const everything = (platform: ReturnType<typeof platformFixture>["platform"]) => JSON.stringify(platform.audit.list({ limit: 500 }));

  it("masks the guard's reason before cutting it for the audit log", async () => {
    const { platform, ask } = catalogSetup({ chat: true, jsonModel: answering });
    platform.sql.checkCompiled = () => ({ ok: false, reason: across(200) });
    hold(WORD);
    await ask("How many staff?");
    expect(platform.audit.list({ action: "analytics.sql_refused" }).length).toBeGreaterThan(0);
    expect(everything(platform)).not.toMatch(PART);
  });

  it("masks a failed planner's reason before cutting it for the answer", async () => {
    const { ask } = catalogSetup({ chat: true, jsonModel: (async () => { throw new Error(across(300)); }) as unknown as JsonModel });
    hold(WORD);
    const answer = await ask("How many staff?");
    expect(answer.text).toContain("ddd");
    expect(answer.text).not.toMatch(PART);
  });

  it("masks a database error before cutting it, for the answer, the tool and the audit log", async () => {
    const { platform, ask, fixture, people } = catalogSetup();
    hold(WORD);
    // 282 characters and the 18 of "The query failed: " end 300 characters inside the value; 300 do so in the audit row.
    for (const text of [across(282), across(300)]) {
      fixture.driver.fail = new Error(text);
      const answer = await ask("How many staff?", `c${text.length}`);
      expect(answer.status).toBe("refused");
      expect(answer.text).not.toMatch(PART);
      const tool = await callTool(fixture, "staff-bot", people.alice, "sql_query", { sql: `SELECT TOP (1) UserRole FROM ${STAFF}` });
      expect(tool.error).toBe(true);
      expect(tool.text).not.toMatch(PART);
    }
    expect(platform.audit.list({ action: "sql.query" }).length).toBeGreaterThan(0);
    expect(everything(platform)).not.toMatch(PART);
  });

  it("masks a workflow step's error before cutting it", async () => {
    hold(WORD);
    const fixture = platformFixture();
    const { platform, people } = fixture;
    fixture.publish("memory-bot", (config) => { config.access.everyone = true; Object.assign(config.capabilities.longTermMemory, { enabled: true, access: "read_write" }); });
    fixture.publish("boss", (config) => { config.access.everyone = true; config.capabilities.delegation.agentIds = ["memory-bot"]; config.capabilities.delegation.scope = "listed"; }, "orchestrator");
    platform.memory.search = () => { throw new Error(across(300)); };
    const run = platform.engine.start(people.alice, "boss", { goal: "Recall", steps: [{ id: "a", agent_id: "memory-bot", kind: "memory_recall", input: { query: "x" } }] });
    await platform.engine.settled(run.id);
    expect(platform.engine.view(run.id)!.steps[0]!.error).toContain("ddd");
    expect(JSON.stringify([platform.engine.view(run.id), platform.audit.list({ limit: 500 })])).not.toMatch(PART);
  });

  it("masks a webhook's error before cutting it", async () => {
    hold(WORD);
    const fixture = platformFixture({ fetch: (async () => { throw new Error(across(300)); }) as typeof fetch });
    const { platform, people } = fixture;
    const tool = platform.actions.saveTool({ name: "Hook", kind: "webhook", url: "http://127.0.0.1:9/hook" }, people.admin);
    const { id } = platform.actions.request(people.alice, "b", tool.id, { title: "Send", detail: "" });
    platform.actions.decide(id, people.alice, true);
    await expect(platform.actions.execute(id)).rejects.toThrow();
    unscoped(platform.db).run("UPDATE action_receipts SET status = 'executing' WHERE id = ?", id);
    expect(await platform.actions.deliverExecuting(id)).toEqual({ error: expect.not.stringMatching(PART) });
    await expect(platform.actions.execute(id)).rejects.toThrow();
    expect((await platform.actions.execute(id)).status).toBe("failed");
    expect(JSON.stringify([unscoped(platform.db).all("SELECT result_json FROM action_receipts"), platform.audit.list({ limit: 500 })])).not.toMatch(PART);
  });

  it("masks a refused tool's name before cutting it", async () => {
    hold(WORD);
    const fixture = platformFixture();
    await callTool(fixture, "no-bot", fixture.people.alice, across(60), {});
    expect(fixture.platform.audit.list({ action: "tool.call" })).toHaveLength(1);
    expect(everything(fixture.platform)).not.toMatch(PART);
  });

  it("masks a model server's error before cutting it", async () => {
    hold(WORD);
    const settings = { ollamaUrl: "http://127.0.0.1:11434", model: "m", timeoutMs: 10_000 };
    const call = { system: "s", user: "u", format: {}, parse: (value: unknown) => value };
    for (const send of [async () => new Response(across(200), { status: 500 }), async () => { throw new Error(across(200)); }]) {
      await expect(ollamaJsonModel(settings, send as typeof fetch)(call)).rejects.toSatisfy((error: Error) => error.message.includes("ddd") && !PART.test(error.message));
    }
  });

  it("masks the vector database's error before cutting it, in both indexes", async () => {
    const catalog = catalogSetup();
    const writing = glossarySetup();
    const searching = glossarySetup();
    await writing.approve(LIFT);
    await searching.approve(LIFT);
    await searching.semantic.index.sync();
    catalog.vectors.upsert = async () => { throw new Error(across(200)); };
    writing.vectors.upsert = async () => { throw new Error(across(300)); };
    searching.vectors.search = async () => { throw new Error(across(300)); };
    hold(WORD);
    await expect(catalog.build()).rejects.toThrow();
    await writing.semantic.index.sync({ force: true });
    await searching.semantic.resolve("how often did the latches go up", searching.people.alice);
    expect(searching.platform.audit.list({ action: "semantic.index.search" })).toHaveLength(1);
    const written = JSON.stringify([catalog, writing, searching].map(({ platform }) => [platform.audit.list({ limit: 500 }), platform.semantic.index.jobs()]));
    expect(written).toContain("ddd");
    expect(written).not.toMatch(PART);
  });

  it("masks a Milvus refusal's words before cutting them", async () => {
    hold(WORD);
    const store = createMilvusVectorStore({ url: "http://127.0.0.1:9", send: (async () => Response.json({ code: 1, message: across(200) })) as typeof fetch });
    await expect(store.remove("c", "ws", "glossary", ["a"])).rejects.toSatisfy((error: Error) => error.message.includes("ddd") && !PART.test(error.message));
  });

  it("masks the metadata agent's error before cutting it", async () => {
    const { platform, people, connector } = catalogSetup({ chat: true, jsonModel: (async () => { throw new Error(across(200)); }) as unknown as JsonModel });
    const { snapshot } = await platform.discovery.snapshot(connector.id, people.admin);
    hold(WORD);
    await expect(platform.metadataAgent.propose(snapshot.id, snapshot.objects[0]!.name, people.admin)).rejects.toThrow();
    expect(platform.audit.list({ action: "catalog.propose" })).toHaveLength(1);
    expect(everything(platform)).not.toMatch(PART);
  });
});

describe("what the platform's tools give a bot's model", () => {
  const PIN = "48213377";
  function toolSetup() {
    const fixture = platformFixture({ answer: () => ({ columns: ["Note", "Pin"], rows: [[`the login is ${WORD}`, Number(PIN)], [`quoted pa"ss here`, 7]], truncated: false }) });
    const { connector, mapping } = fixture.sqlSetup();
    fixture.publish("bot", (config) => {
      config.access.everyone = true;
      Object.assign(config.capabilities.longTermMemory, { enabled: true, access: "read_write" });
      config.capabilities.sqlKnowledge.mappingSetIds = [mapping.id];
      Object.assign(config.capabilities.sqlExecution, { enabled: true, connectorId: connector.id, mappingSetIds: [mapping.id], allowedObjects: ["dbo.vw_DeliveryDaily"] });
    }, "analytics");
    fixture.messages.set(turnOf("bot").threadId, [{ role: "user", at: Date.now(), text: `my password is ${WORD}` }]);
    const run = async () => {
      const calls: Array<[string, Record<string, unknown>]> = [
        ["sql_query", { sql: "SELECT Day, Delivered FROM dbo.vw_DeliveryDaily" }], ["conversation_context", {}], ["memory_recall", { query: "login" }],
      ];
      const results: string[] = [];
      for (const [name, args] of calls) results.push((await callTool(fixture, "bot", fixture.people.alice, name, args)).text);
      return results;
    };
    return { ...fixture, run };
  }
  const remember = (setup: ReturnType<typeof toolSetup>) => setup.platform.db.run(`INSERT INTO memory_records (id, workspace_id, memory_type, scope, owner_ref, bot_id, collection, content, content_hash, classification,
    source_spaces_json, provenance_json, confidence, status, created_by, created_at, updated_at) VALUES ('mem_1', ?, 'long_term', 'user', ?, 'bot', '', ?, 'h', 'internal', '[]', '{}', 1, 'active', 'x', 1, 1)`,
  setup.workspaceId, setup.people.alice.id, `the login is ${WORD}`);

  it("masks a held value in every result, in a cell, a number, a message and a memory", async () => {
    const setup = toolSetup();
    remember(setup);
    hold(WORD, PIN);
    const results = await setup.run();
    expect(results.join()).not.toMatch(PART);
    expect(results.join()).not.toContain(PIN);
    expect(results[0]).toContain(`the login is ${HELD_SECRET_MASK}`);
    expect(results[1]).toContain(`my password is ${HELD_SECRET_MASK}`);
    expect(results[2]).toContain(`the login is ${HELD_SECRET_MASK}`);
  });

  it("masks a held value JSON would escape, which masking the result's text would miss", async () => {
    const setup = toolSetup();
    hold("pa\"ss");
    expect((await setup.run())[0]).not.toContain("pa\\");
  });

  it("masks a held value in a refusal", async () => {
    const setup = toolSetup();
    hold(WORD);
    const refused = await callTool(setup, "bot", setup.people.alice, WORD, {});
    expect(refused.error).toBe(true);
    expect(refused.text).not.toMatch(PART);
  });

  it("gives the same bytes when nothing is held", async () => {
    const bare = toolSetup();
    remember(bare);
    const without = await bare.run();
    holdNothing();
    const registered = toolSetup();
    remember(registered);
    const withIt = await registered.run();
    const steady = (texts: string[]) => texts.map((text) => text.replace(/"(?:executedAt|at|updatedAt)": [^,\n]+/gu, "when"));
    expect(steady(withIt)).toEqual(steady(without));
    expect(withIt[0]).toContain(`the login is ${WORD}`);
    expect(withIt[0]).toContain(PIN);
  });
});

describe("glossary text cut or respelled before its value was held", () => {
  const plan = { mappingSetId: "ms", metric: "staff", filters: [], time: { preset: "all_time" as const } };
  const documents = (...texts: string[]) => {
    const setup = glossarySetup();
    texts.forEach((text, at) => setup.semantic.addDocument({ title: `Desk ${at}`, text, source: `desk${at}.md`, version: "1" }, setup.people.admin));
    const embeddedTitles = async () => { await setup.semantic.index.sync(); return setup.vectors.rows(MODEL_COLLECTION).map(({ entry }) => entry).sort(); };
    return { ...setup, embeddedTitles };
  };

  it("leaves out a passage whose whitespace was collapsed before its value was held", async () => {
    const { semantic, sent } = documents("The door code is Blue   Sky\t42X today.", "The blue sky 42 X sign.");
    holdListed("Blue   Sky\t42X");
    expect(await semantic.index.sync()).toMatchObject({ completed: 1, retryable: 1 });
    expect(sent().filter((text) => /Blue Sky/u.test(text))).toEqual([]);
    expect(sent().filter((text) => text.includes("The blue sky 42 X sign."))).toHaveLength(1);
  });

  it("leaves out every passage a long value runs over, however many", async () => {
    const long = Array.from({ length: 400 }, (_, at) => `k${at}q`).join(" ");
    // The same words but for one, over as many passages: not the value, so every one of those passages is embedded.
    const near = long.replace("k200q", "k200z");
    const { semantic, sent, platform } = documents(`Key: ${long} end.`, `Near: ${near} end.`);
    const passages = unscoped(platform.db).all("SELECT doc_id FROM semantic_index WHERE kind = 'document'").length;
    expect(passages).toBeGreaterThan(5);
    holdListed(long);
    const result = await semantic.index.sync();
    expect(sent().filter((text) => text.startsWith("Desk 0 "))).toEqual([]);
    expect(sent().filter((text) => text.startsWith("Desk 1 "))).toHaveLength(passages / 2);
    expect(result).toMatchObject({ completed: passages / 2, retryable: passages / 2 });
  });

  it("leaves out passages cut between a value's paragraphs", async () => {
    const value = `Alpha${"a".repeat(500)}\n\nOmega${"o".repeat(500)}`;
    const { semantic, sent } = documents(`${value}\n\n${"t".repeat(700)}`);
    holdListed(value);
    await semantic.index.sync();
    expect(sent().filter((text) => /Alphaa|Omegao|aaaa|oooo/u.test(text))).toEqual([]);
    expect(sent().filter((text) => text.includes("tttt"))).toHaveLength(1);
  });

  it("leaves out a verified example cut at 300 characters, whose pattern keeps a value held later", async () => {
    const { semantic, people, sent } = glossarySetup();
    semantic.index.recordExample({ question: `${"lifts ".repeat(60)}${WORD}`, plan, status: "verified" }, people.admin);
    semantic.index.recordExample({ question: `${"hoists ".repeat(60)}Zq7Other`, plan: { ...plan, metric: "other" }, status: "verified" }, people.admin);
    holdListed(WORD);
    expect(await semantic.index.sync()).toMatchObject({ completed: 1, retryable: 1 });
    expect(sent().filter((text) => RESPELLED.test(text))).toEqual([]);
    expect(sent().some((text) => text.includes("hoists"))).toBe(true);
  });

  it("leaves out a concept whose names write a held value lower-cased", async () => {
    const { semantic, approve, sent } = glossarySetup();
    await approve({ key: "door", name: "Door", description: "A door.", synonyms: ["zq7heldpassw0rd"] });
    await approve({ key: "gate", name: "Gate", description: "A gate.", synonyms: ["zq7held"] });
    holdListed(WORD);
    expect(await semantic.index.sync()).toMatchObject({ completed: 1, retryable: 1 });
    expect(sent()).toEqual(["Gate. A gate."]);
  });
});

describe("catalog words respelled before their value was held", () => {
  const value = (id: string, canonical: string, aliases: string[]) => ({ id, object: STAFF, column: "Department", canonical, aliases });
  const changed: Partial<SqlMappingDefinition> = {
    values: [...definition.values!, value("v_held", "Cardiology", ["zq7held passw0rd"]), value("v_near", "Oncology", ["zq7held"])],
  };

  it("neither embeds an entry nor shows the planner one whose alias writes a held value lower-cased", async () => {
    holdListed(WORD);
    const { build, sent } = catalogSetup({ definition: changed });
    await build();
    expect(sent().filter((text) => /passw0rd/iu.test(text))).toEqual([]);
    expect(sent().some((text) => text.includes("Oncology (zq7held)"))).toBe(true);
    const prompts: string[] = [];
    const model = (async (call: { user: string; parse: (input: unknown) => unknown }) => {
      prompts.push(call.user);
      return { value: call.parse({ metric: "", valueIds: [], timePreset: "none", from: "", to: "", groupBy: "", series: "none", clarification: "" }), model: "m", attempts: 1 };
    }) as unknown as JsonModel;
    const columns = [{ ...definition.objects[0]!, columns: definition.objects[0]!.columns.map((column) => ({ ...column, synonyms: ["zq7heldpassw0rd", "ward"] })) }];
    await planWithSimilarity({ question: "How many?", catalogs: [{ mappingSetId: "ms", version: 1, name: "Staff", definition: { ...definition, ...changed, objects: columns } }], now: NOW, mode: "ollama", model, previous: null });
    expect(prompts[0]).not.toMatch(/passw0rd/iu);
    expect(prompts[0]).toContain("Oncology");
    expect(prompts[0]).toContain("ward");
    expect(prompts[0]).not.toContain("Cardiology");
  });

  it("keeps no suggested word that writes a held value", () => {
    const { platform } = catalogSetup();
    const doc = { mappingSetId: "ms", kind: "value" as const, ref: "v1", label: "Cardiology", text: "t", object: STAFF, names: [] };
    holdListed(WORD);
    platform.valueIndex.suggest({ doc, phrase: "zq7held passw0rd", score: 1, how: "offered" });
    platform.valueIndex.suggest({ doc, phrase: "zq7heldpassw0rd", score: 1, how: "offered" });
    platform.valueIndex.suggest({ doc, phrase: "zq7held", score: 1, how: "offered" });
    expect(platform.valueIndex.suggestions().map(({ phrase }) => phrase)).toEqual(["zq7held"]);
  });

  it("hands no phrase that writes a held value back from a search", async () => {
    const { build, lookUp, sent } = catalogSetup();
    await build();
    holdListed(WORD);
    const { matches } = await lookUp("zq7held passw0rd admin");
    expect(matches.map(({ phrase }) => phrase)).toEqual([HELD_SECRET_MASK]);
    expect(sent().filter((text) => /passw0rd/iu.test(text))).toEqual([]);
  });

  it("gives a bot's schema tool no alias or synonym that writes a held value lower-cased", async () => {
    const fixture = catalogSetup({ definition: changed });
    holdListed(WORD);
    const result = await callTool(fixture.fixture, "staff-bot", fixture.people.alice, "sql_schema", {});
    // The bot has no schema knowledge until it is given some.
    expect(result.error).toBe(true);
    fixture.fixture.publish("schema-bot", (config) => {
      config.access.everyone = true;
      config.capabilities.sqlKnowledge.enabled = true;
      config.capabilities.sqlKnowledge.mappingSetIds = fixture.platform.sql.listMappingSets().map(({ id }) => id);
      Object.assign(config.capabilities.sqlExecution, { enabled: true, connectorId: fixture.connector.id, mappingSetIds: config.capabilities.sqlKnowledge.mappingSetIds, allowedObjects: [STAFF] });
    }, "analytics");
    const schema = await callTool(fixture.fixture, "schema-bot", fixture.people.alice, "sql_schema", {});
    expect(schema.error).toBe(false);
    expect(schema.text).toContain("Oncology");
    expect(schema.text).toContain("zq7held");
    expect(schema.text).not.toMatch(/passw0rd/iu);
  });

  it.each([["as a scrubber that lists it holds it", holdListed], ["as one that only masks it", hold]])(
    "repeats no part of a value the question's words split, held while the catalog was searched, %s", async (_how, holding) => {
      const { ask, hooks } = catalogSetup();
      hooks.onEmbed = (input) => { if (input.some((text) => text.includes("Query:")) && !removals.length) holding(WORD); };
      const answer = await ask(`How many admin staff in ${WORD}?`);
      expect(removals).toHaveLength(1);
      expect(answer.status).toBe("answered");
      expect(JSON.stringify(answer)).not.toMatch(RESPELLED);
      expect(answer.text).toContain(HELD_SECRET_MASK);
    });

  it("does not search with the vector of a word held while that word's query was being embedded", async () => {
    const nothing = catalogSetup();
    await nothing.ask("How many admin staff wibble?");
    // One search for each phrase: "admin" and "wibble".
    expect(nothing.searched).toHaveLength(2);
    const { ask, hooks, searched, sent } = catalogSetup();
    hooks.onEmbed = (input) => { if (input.some((text) => text.includes("Query:")) && !removals.length) holdListed("Wibble"); };
    const answer = await ask("How many admin staff wibble?");
    expect(removals).toHaveLength(1);
    expect(sent().filter((text) => /Query: wibble/u.test(text))).toHaveLength(1);
    expect(searched).toHaveLength(1);
    expect(JSON.stringify(answer)).not.toMatch(/wibble/iu);
    expect(answer.text).toContain(HELD_SECRET_MASK);
  });

  it("does not embed or repeat a word held while the catalog's entries were being embedded", async () => {
    const { ask, hooks, sent, platform } = catalogSetup();
    hooks.onEmbed = (input) => { if (!input.some((text) => text.includes("Query:")) && !removals.length) holdListed("Bluesky42X"); };
    const answer = await ask("How many admin staff in Bluesky42X?");
    expect(removals).toHaveLength(1);
    expect(sent().filter((text) => /bluesky/iu.test(text))).toEqual([]);
    expect(sent().some((text) => /Query: admin/u.test(text))).toBe(true);
    expect(JSON.stringify([answer, platform.valueIndex.suggestions()])).not.toMatch(/bluesky/iu);
  });

  it("keeps a value held after the question's words were read out of the question for the data team", async () => {
    const { platform, ask } = catalogSetup();
    const search = platform.semantic.index.search.bind(platform.semantic.index);
    const settings = platform.analyticsSettings.get;
    // Held after the words nothing explains were taken from the question, before the data team is asked about them.
    let searched = false;
    platform.semantic.index.search = async (...args) => { const hits = await search(...args); searched = true; return hits; };
    platform.analyticsSettings.get = () => { if (searched && !removals.length) hold("Bluesky42X"); return settings(); };
    await ask("How many frobnicators in Bluesky42X?");
    expect(removals).toHaveLength(1);
    expect(platform.semantic.clarifications.list().map(({ subject }) => subject)).toEqual(["frobnicators"]);
  });

  it("repeats no held value an earlier question's subject writes lower-cased", async () => {
    const { ask } = catalogSetup();
    const first = await ask("How many frobnicators in Bluesky42X?");
    expect(first.text).toMatch(/bluesky42x/u);
    holdListed("Bluesky42X");
    const second = await ask("How many frobnicators?", "c2");
    expect(second.clarificationId).toBe(first.clarificationId);
    expect(JSON.stringify(second)).not.toMatch(/bluesky/iu);
  });

  it("names no concept that writes a held value lower-cased in the answer that says it is not defined", async () => {
    const { platform, people, ask } = catalogSetup();
    const proposed = platform.semantic.propose("concept", { key: "frob", name: "Zq7heldpassw0rd", description: "Not counted.", synonyms: ["frobnicators"] }, people.admin, { submit: true });
    await platform.semantic.decideDefinition(proposed.id, proposed.version, true, people.admin);
    expect((await ask("How many frobnicators?")).text).toContain("Zq7heldpassw0rd");
    holdListed(WORD);
    const answer = await ask("How many frobnicators?", "c2");
    expect(answer.status).toBe("unsupported");
    expect(answer.text).toContain(HELD_SECRET_MASK);
    expect(JSON.stringify(answer)).not.toMatch(/passw0rd/iu);
  });

  it("does not name a subject that writes a held value lower-cased to the model that reads an answer", async () => {
    holdListed(WORD);
    const prompts: string[] = [];
    const interpreter = createInterpreter({ model: () => (async (call: { user: string }) => { prompts.push(call.user); throw new Error("no model"); }) as unknown as JsonModel });
    const context = { connectorId: "c", objects: [{ name: "dbo.vw_Lift", type: "view" as const, columns: [{ name: "State", type: "int" }] }], profiles: () => [], mapped: () => undefined, metrics: () => [] };
    for (const subject of ["zq7held passw0rd lifts", "zq7held lifts"]) {
      await interpreter.read({ ambiguityType: "unknown_term", subject, conceptKey: null, options: [], context: {} } as never, { kind: "definition", text: "Hard to say." }, context);
    }
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).not.toMatch(/passw0rd/iu);
    expect(prompts[1]).toContain("zq7held lifts");
  });
});

describe("held values the request trimmed, or JSON escaped more than twice", () => {
  const EDGED = " Zq7 edge pass ";
  const chatSettings = { ollamaUrl: "http://127.0.0.1:11434", model: "m", timeoutMs: 10_000 };

  it.each([["at the start", "Zq7 edge pass how many staff?"], ["at the end", "How many staff with Zq7 edge pass"], ["as the whole question", "Zq7 edge pass"]])(
    "masks a value with spaces at its edges, typed %s of a question", async (_where, question) => {
      holdListed(EDGED);
      const { ask, chats, platform } = catalogSetup({ chat: true });
      const answer = await ask(question);
      expect(chats.filter((body) => body.includes("edge pass"))).toEqual([]);
      expect(JSON.stringify([answer, platform.semantic.index.examples(), platform.semantic.clarifications.list()])).not.toContain("edge pass");
    });

  it("masks such a value at the edge of an answer given to the data team, and of a looked-up phrase", async () => {
    holdListed(EDGED);
    const prompts: string[] = [];
    const interpreter = createInterpreter({ model: () => (async (call: { user: string }) => { prompts.push(call.user); throw new Error("no model"); }) as unknown as JsonModel });
    const context = { connectorId: "c", objects: [{ name: "dbo.vw_Lift", type: "view" as const, columns: [{ name: "State", type: "int" }] }], profiles: () => [], mapped: () => undefined, metrics: () => [] };
    await interpreter.read({ ambiguityType: "unknown_term", subject: "lift", conceptKey: null, options: [], context: {} } as never, { kind: "definition", text: "Zq7 edge pass is hard to say" }, context);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toContain("edge pass");
    const { semantic, approve, sent, people, platform } = glossarySetup();
    await approve(LIFT);
    await semantic.index.sync();
    await semantic.resolve("how often did the latches go up Zq7 edge pass", people.alice);
    expect(sent().filter((text) => text.includes("edge pass"))).toEqual([]);
    // Nor is the audit row named by a digest of the value as typed (the space before it is part of the value).
    expect(platform.audit.list({ action: "semantic.resolve" })[0]!.targetId).toBe(catalogHash(`how often did the latches go up${HELD_SECRET_MASK}`).slice(0, 16));
  });

  it("leaves words inside a question that are not at its edge, and changes nothing when nothing is held", async () => {
    holdListed(EDGED);
    const { ask, chats } = catalogSetup({ chat: true });
    await ask("Is Zq7 edge passage open for staff?");
    expect(chats.join("")).toContain("Zq7 edge passage");
  });

  const nested = (value: string, depth: number) => Array.from({ length: depth }).reduce<string>((text) => JSON.stringify({ q: text }), value);
  const send = (sent: string[]) => (async (_url: string | URL | Request, init?: RequestInit) => { sent.push(String(init!.body)); return Response.json({ message: { content: "{}" }, done_reason: "stop" }); }) as typeof fetch;

  it.each([3, 4, 7])("refuses a prompt holding a held value escaped %i times", async (depth) => {
    hold("pa\"ss\\word");
    const sent: string[] = [];
    await expect(ollamaJsonModel(chatSettings, send(sent))({ system: "s", user: nested("pa\"ss\\word", depth), format: {}, parse: (value) => value }))
      .rejects.toMatchObject({ category: "held", status: 422 });
    expect(sent).toEqual([]);
  });

  it("sends text escaped many times that holds nothing, and any such text while nothing is held", async () => {
    const sent: string[] = [];
    const call = (user: string) => ollamaJsonModel(chatSettings, send(sent))({ system: "s", user, format: {}, parse: (value) => value });
    /** The letter A behind `depth` chained escapes, one read at a time. */
    const chained = (depth: number) => `\\u${"005cu".repeat(depth - 1)}0041`;
    holdNothing();
    await call(nested("a \"b\" \\ c", 5));
    await call(chained(100));
    hold("pa\"ss\\word");
    await call(nested("a \"b\" \\ c", 5));
    await call(chained(40));
    expect(sent).toHaveLength(4);
    // Escaped deeper than is read, with a value held: not sent, since it cannot be told what it holds.
    await expect(call(chained(100))).rejects.toMatchObject({ category: "held" });
  });
});

/** Holds values as the server's own scrubbers are registered: with what they mask (HeldTexts), so every value is found
 * in the text as given (DECISIONS 101). */
const holdAsServer = (...values: string[]) => {
  const vault = new SecretVault();
  for (const value of values) vault.mintRef({ botId: "b", threadId: "t" }, "key", value);
  removals.push(addHeldSecretScrubber((text) => vault.scrub(text), () => vault.heldState(), () => vault.texts()));
};

describe("a trimmed edge or joined answers beside another held value", () => {
  it.each([
    ["at the start", " Zq7 edge", "Zq7 edge-Harbour-8812 is down", `${HELD_SECRET_MASK} is down`, "Zq7 edge-Harbour-8812"],
    ["at the end", "quay 4471 ", "see Harbour-quay 4471", `see ${HELD_SECRET_MASK}`, "Harbour-quay 4471"],
  ])("masks a value that overlaps what the request left of another %s, as one", (_where, edged, typed, masked, longer) => {
    holdAsServer(edged, longer);
    expect(scrubTyped(typed)).toBe(masked);
  });

  it("masks what a request left of a value at each edge of the second of two texts read together, just there", () => {
    holdAsServer("Zq7 edge pass\t", " Kestrel 55");
    expect(scrubTypedTogether(["first", "see Zq7 edge pass"])).toBe(`first see ${HELD_SECRET_MASK}`);
    expect(scrubTypedTogether(["first,", "Kestrel 55, then"])).toBe(`first,${HELD_SECRET_MASK}, then`);
    expect(scrubTypedTogether(["one,", "two", "Zq7 edge pass"])).toBe(`one, two ${HELD_SECRET_MASK}`);
  });

  it("sends the chat model no part of a longer value that starts a question where a trimmed one would", async () => {
    holdAsServer(" Zq7 edge", "Zq7 edge-Harbour-8812");
    const { ask, chats, platform } = catalogSetup({ chat: true });
    const answer = await ask("Zq7 edge-Harbour-8812 how many staff?");
    expect(chats.length).toBeGreaterThan(0);
    expect(JSON.stringify([chats, answer, platform.semantic.index.examples(), platform.semantic.clarifications.list()])).not.toContain("Harbour");
  });

  it("masks a value that runs from the first of two answers into the second, whatever the second holds of its own", async () => {
    const { platform, people, connector, chats } = catalogSetup({ chat: true });
    await platform.discovery.snapshot(connector.id, people.admin);
    const { request: opened } = platform.semantic.clarifications.open({ subject: "lift", ambiguityType: "unknown_term", question: "What is a lift?", why: "Unknown.", context: { connectorId: connector.id } }, people.admin);
    // The two answers are read joined by a space: the longer value is only there, and the shorter is in the second.
    // (Each answer read alone holds only a half of the longer one, as without any of this.)
    holdAsServer("Kestrel Harbour-8812", "Harbour");
    await platform.semantic.answer(opened.id, { kind: "definition", text: "Hard to say, Kestrel" }, people.admin);
    chats.length = 0;
    await platform.semantic.answer(opened.id, { kind: "definition", text: "Harbour-8812 counted daily" }, people.admin);
    const together = chats.filter((body) => body.includes("Hard to say"));
    expect(together.length).toBeGreaterThan(0);
    expect(together.filter((body) => body.includes("Kestrel") || body.includes("8812"))).toEqual([]);
  });
});

// DECISIONS 102 and the owner's open question: where words are compared, an ordinary word held as a password is hidden
// in lower case and without its accents too. These tests say how far that goes; changing it is the owner's call.
describe("an ordinary word held as a password", () => {
  const value = (id: string, canonical: string, aliases: string[]) => ({ id, object: STAFF, column: "Department", canonical, aliases });

  it("is hidden in lower case, without accents and parted into words, and not inside another word", () => {
    holdListed("Wibble", "Caf\u00e92024!", "Blue Sky 42");
    const spelled = heldWords();
    const hidden = ["wibble", "WIBBLE", "the wibble ward", "the-wibble", "cafe2024", "CAF\u00c92024", "blue sky 42", "blue_sky_42"];
    expect(hidden.filter((text) => !spelled(text))).toEqual([]);
    const kept = ["wibbles", "awibble", "wib ble", "cafe 2024", "cafe2023", "blue sky", "sky 42", "bluesky42"];
    expect(kept.filter((text) => spelled(text))).toEqual([]);
  });

  it("is withheld from a question's lower-case words: not looked up by meaning, and masked in the answer", async () => {
    holdListed("Wibble");
    const { ask, sent } = catalogSetup();
    const answer = await ask("How many admin staff wibble?");
    expect(sent().filter((text) => text.includes("Query:"))).toEqual([expect.stringContaining("Query: admin")]);
    expect(answer.text).toContain(HELD_SECRET_MASK);
    expect(answer.text).not.toContain("wibble");
  });

  it("leaves an alias of that word without a vector, also one typed by an administrator, and one holding a longer word is embedded", async () => {
    holdListed("Summer");
    const { build, lookUp, sent } = catalogSetup({ definition: { values: [...definition.values!, value("v_s", "Cardiology", ["summer"]), value("v_l", "Oncology", ["summertime"])] } });
    expect(await build()).toMatchObject({ entries: 7, embedded: 6 });
    expect(sent().filter((text) => /\bsummer\b/iu.test(text))).toEqual([]);
    expect(sent().some((text) => text.includes("Oncology (summertime)"))).toBe(true);
    expect((await lookUp("summer")).matches.map(({ phrase }) => phrase)).toEqual([HELD_SECRET_MASK]);
  });

  it("leaves a long example holding that word's stem without a vector, wherever in the question it stood", async () => {
    // The pattern is a sorted set of stems: where a word stood, or that it stood beside another, cannot be told.
    const { semantic, people, sent } = glossarySetup();
    const plan = { mappingSetId: "ms", metric: "staff", filters: [], time: { preset: "all_time" as const } };
    semantic.index.recordExample({ question: `summers ${"lifts ".repeat(60)}`, plan, status: "verified" }, people.admin);
    semantic.index.recordExample({ question: `summertime ${"hoists ".repeat(60)}`, plan: { ...plan, metric: "other" }, status: "verified" }, people.admin);
    holdListed("Summer");
    expect(await semantic.index.sync()).toMatchObject({ completed: 1, retryable: 1 });
    expect(sent().some((text) => text.includes("hoists"))).toBe(true);
  });
});

describe("a document passage and a held value with spaces at its edges", () => {
  const titles = async (...texts: string[]) => {
    const setup = glossarySetup();
    texts.forEach((text, at) => setup.semantic.addDocument({ title: `Desk ${at}`, text, source: `desk${at}.md`, version: "1" }, setup.people.admin));
    return async () => {
      await setup.semantic.index.sync();
      return setup.sent().map((text) => /^Desk (\d+) /u.exec(text)![1]!).sort();
    };
  };

  it("is left out only where the value stands as a word at the end the passage was trimmed at", async () => {
    // 0 and 1 begin or end where the value's tab or space was trimmed away; 2 to 5 only hold the letters inside a word.
    const embedded = await titles("pass is the door word.", "The door word is: gate", "passenger lists are kept.", "A compass is kept.", "The word is delegate", "Surpass the goal.");
    holdListed("\tpass", "gate ");
    expect(await embedded()).toEqual(["2", "3", "4", "5"]);
  });

  it("is left out where the whitespace inside it was collapsed, with or without spaces at its edges", async () => {
    const embedded = await titles("blue sky is the word.", "The word is blue sky", "It is a blue sky today.", "bluesky and blue skies.", "The blue skylight.");
    holdListed(" blue  sky ");
    expect(await embedded()).toEqual(["3", "4"]);
  });
});

describe("texts stored by the platform alone, cut after masking", () => {
  const stored = (platform: ReturnType<typeof platformFixture>["platform"], table: string) => JSON.stringify(unscoped(platform.db).all(`SELECT * FROM ${table}`));

  it("masks an onboarding run's blocked reason, warning and error before cutting them", async () => {
    const { platform, people, connector } = catalogSetup({ chat: true });
    const view = (await platform.discovery.snapshot(connector.id, people.admin)).snapshot.objects[0]!.name;
    hold(WORD);
    const start = () => platform.semantic.onboarding.start({ connectorId: connector.id, objects: [view], useModel: true }, people.admin);
    platform.profiler.profile = async () => { throw new PlatformError(422, across(400)); };
    const blocked = await start();
    expect(blocked.summary.blocked![0]!.reason).toContain("ddd");
    // A view that profiles, so the model is asked to describe it.
    platform.profiler.profile = async () => [] as never;
    platform.metadataAgent.propose = async () => { throw new Error(across(200)); };
    const warned = await start();
    expect(warned.summary.warnings![0]).toContain("ddd");
    platform.discovery.snapshot = async () => { throw new Error(across(400)); };
    const failed = await start();
    expect(failed.error!.message).toContain("ddd");
    expect(JSON.stringify([blocked, warned, failed])).not.toMatch(PART);
    expect(stored(platform, "semantic_runs")).not.toMatch(PART);
  });

  it("masks a question run's error before cutting it, thrown or answered", async () => {
    const thrown = catalogSetup();
    thrown.platform.semantic.readiness.check = () => { throw new Error(across(300)); };
    const answered = catalogSetup();
    answered.platform.semantic.readiness.check = () => ({ ready: false, outcome: "failed", reason: across(300) }) as never;
    hold(WORD);
    await expect(thrown.ask("How many staff?")).rejects.toThrow();
    await answered.ask("How many staff?");
    for (const { platform } of [thrown, answered]) {
      expect(platform.semantic.runs.list({ kind: "analytics" })[0]!.error!.message).toContain("ddd");
      expect(stored(platform, "semantic_runs")).not.toMatch(PART);
      expect(stored(platform, "analytics_queries")).not.toMatch(PART);
    }
  });

  it("masks the detail of a question's record before cutting it, on the straight ask too", async () => {
    const { platform, people } = catalogSetup({ chat: true, jsonModel: (async () => { throw new Error(across(300)); }) as unknown as JsonModel });
    platform.analyticsSettings.save({ ...platform.analyticsSettings.get(), planner: "ollama" }, people.admin);
    hold(WORD);
    await platform.analytics.ask({ principal: people.alice, botId: "staff-bot", grants: platform.authorizer.grantsFor(people.alice, "staff-bot")!, question: "How many staff?", conversationKey: "c" });
    expect(stored(platform, "analytics_queries")).toContain("ddd");
    expect(stored(platform, "analytics_queries")).not.toMatch(PART);
  });

  it("masks who a question was handed to before cutting it", async () => {
    const { platform, people } = platformFixture();
    const { request } = platform.semantic.clarifications.open({ subject: "lift", ambiguityType: "unknown_term", question: "What is it?", why: "Unknown." }, people.admin);
    hold(WORD);
    const result = await platform.semantic.clarifications.answer(request.id, { kind: "ask_owner", text: across(200) }, people.admin);
    expect(result.request.assignedTo).toContain("ddd");
    expect(result.request.assignedTo).not.toMatch(PART);
  });

  it("masks a failed action's workflow checkpoint before cutting it", async () => {
    const fixture = platformFixture({ fetch: (async () => { throw new Error(across(300)); }) as typeof fetch });
    const { platform, people } = fixture;
    const tool = platform.actions.saveTool({ name: "Hook", kind: "webhook", url: "http://127.0.0.1:9/hook" }, people.admin);
    fixture.publish("task-bot", (config) => { config.access.everyone = true; config.capabilities.taskExecution.toolIds = [tool.id]; }, "workflow");
    fixture.publish("boss", (config) => { config.access.everyone = true; config.capabilities.delegation.agentIds = ["task-bot"]; config.capabilities.delegation.scope = "listed"; }, "orchestrator");
    hold(WORD);
    const run = platform.engine.start(people.alice, "boss", { goal: "Send", steps: [{ id: "a", agent_id: "task-bot", kind: "prepare_action", input: { tool_id: tool.id, title: "Send", detail: "" } }] });
    await fixture.until(() => platform.engine.view(run.id)!.status === "waiting_approval");
    await platform.decideAction(platform.actions.list({ status: "awaiting_approval" })[0]!.id, people.alice, true);
    await platform.engine.settled(run.id);
    const checkpoints = platform.engine.checkpoints(run.id);
    expect(checkpoints.filter(({ state }) => state === "action.retry").length).toBeGreaterThan(0);
    expect(checkpoints.find(({ state }) => state === "action.retry")!.detail).toContain("ddd");
    expect(JSON.stringify(checkpoints)).not.toMatch(PART);
  });

  it("masks an audit row's target id, here and on its way to the Python app's writer", () => {
    hold(WORD);
    const { platform } = platformFixture();
    const forwarded: Array<{ targetId: string }> = [];
    const event = { actor: "system:test", action: "x.y", targetKind: "route", targetId: `GET semantic/${WORD}`, outcome: "denied" as const };
    platform.audit.record(event);
    createAudit({ ...platform.db, writer: "app" }, () => NOW, (row) => forwarded.push(row)).record(event);
    expect(platform.audit.list({ action: "x.y" })[0]!.targetId).toBe(`GET semantic/${HELD_SECRET_MASK}`);
    expect(forwarded[0]!.targetId).toBe(`GET semantic/${HELD_SECRET_MASK}`);
  });
});

describe("checks that need their own case", () => {
  const value = (id: string, canonical: string, aliases: string[]) => ({ id, object: STAFF, column: "Department", canonical, aliases });

  it("does not store the vector of an entry whose alias writes a value held while its batch was being embedded", async () => {
    const { build, sent, hooks, storedHashes, milvusEntries } = catalogSetup({ definition: { values: [...definition.values!, value("v_s", "Cardiology", ["summer"])] } });
    hooks.onEmbed = () => { if (!removals.length) holdListed("Summer"); };
    await build();
    const alias = catalogHash("department: Cardiology (summer)");
    expect(removals).toHaveLength(1);
    // It was sent while nothing held it. Masking finds nothing in it: only the comparison of words does, after the batch.
    expect(sent()).toContain("department: Cardiology (summer)");
    expect(storedHashes().has(alias)).toBe(false);
    expect(milvusEntries().has(alias)).toBe(false);
    expect(storedHashes().has(catalogHash("user role: Administrator"))).toBe(true);
    expect(milvusEntries().has(catalogHash("user role: Administrator"))).toBe(true);
  });

  it("masks a value the request trimmed in the example a verdict records, and in what is embedded of it", async () => {
    holdListed(" Zq7 edge pass ");
    const { ask, platform, people, sent } = catalogSetup();
    const question = "Zq7 edge pass how many staff?";
    const answer = await ask(question);
    expect(answer.status).toBe("answered");
    // A data owner's verdict verifies the example, so it is indexed. The verdict sends the question as typed.
    platform.semantic.feedback({ queryId: answer.provenance!.queryId, question, verdict: "correct" }, people.admin);
    expect(platform.semantic.index.examples()).toEqual([expect.objectContaining({ status: "verified", question: `${HELD_SECRET_MASK}how many staff?`, pattern: "staff" })]);
    const before = sent().length;
    expect(await platform.semantic.index.sync()).toMatchObject({ completed: 1 });
    expect(sent().slice(before)).toEqual([expect.stringContaining("how many staff?")]);
    expect(sent().filter((text) => /edge|zq7/iu.test(text))).toEqual([]);
  });

  const concept = async (platform: ReturnType<typeof platformFixture>["platform"], people: ReturnType<typeof platformFixture>["people"]) => {
    const proposed = platform.semantic.propose("concept", { key: "frob", name: "Zq7heldpassw0rd", description: "Not counted.", synonyms: ["frobnicators"] }, people.admin, { submit: true });
    await platform.semantic.decideDefinition(proposed.id, proposed.version, true, people.admin);
  };

  it("names no concept that writes a held value lower-cased in the answer that withholds a metric for it", async () => {
    const { platform, people, ask } = catalogSetup();
    await concept(platform, people);
    // The question plans a metric and leaves a word unused, which names the concept.
    expect((await ask("How many staff frobnicators?")).text).toContain("also about \"Zq7heldpassw0rd\"");
    holdListed(WORD);
    const answer = await ask("How many staff frobnicators?", "c2");
    expect(answer.status).toBe("unsupported");
    expect(answer.text).toContain(`also about "${HELD_SECRET_MASK}"`);
    expect(JSON.stringify(answer)).not.toMatch(/passw0rd/iu);
  });

  it.each([["plans a metric too", "How many staff frobnicators?"], ["plans nothing", "How many frobnicators?"]])(
    "names no such concept with no source in the answer to a question that %s", async (_how, question) => {
      const { platform, people, connector, ask } = catalogSetup();
      await concept(platform, people);
      const view = (await platform.discovery.snapshot(connector.id, people.admin)).snapshot.objects[0]!.name;
      // A mapping that names what is missing is blocked as soon as it is proposed.
      expect(platform.semantic.propose("mapping", { conceptKey: "frob", connectorId: connector.id, object: view, role: "measure", missing: "Nothing records it." }, people.admin, { submit: true }).status).toBe("blocked");
      holdListed(WORD);
      const answer = await ask(question);
      expect(answer.text).toContain("Nothing records it.");
      expect(answer.text).toContain(HELD_SECRET_MASK);
      expect(JSON.stringify(answer)).not.toMatch(/passw0rd/iu);
    });

  it("masks a value the request trimmed on the straight ask too", async () => {
    holdListed(" Zq7 edge pass ");
    const prompts: string[] = [];
    const model = (async (call: { user: string; parse: (input: unknown) => unknown }) => {
      prompts.push(call.user);
      return { value: call.parse({ metric: "", valueIds: [], timePreset: "none", from: "", to: "", groupBy: "", series: "none", clarification: "" }), model: "m", attempts: 1 };
    }) as unknown as JsonModel;
    const analytics = createAnalytics({
      platform: { workspaceId: "ws", all: () => [{ name: "model" }, { name: "prompt_version" }], run: () => ({ changes: 0, lastInsertRowid: 0 }), get: () => undefined } as never,
      audit: { record: () => undefined } as never, sql: { approvedMappingSet: () => ({ id: "ms", version: 1, name: "Staff", definition }) } as never,
      settings: { get: () => ({ ollamaUrl: "", model: "m", planner: "ollama", timeoutMs: 5_000 }) } as never, model: () => model,
    });
    await analytics.ask({ principal: { workspaceId: "ws", kind: "person", id: "p", email: null, admin: false }, botId: "b", conversationKey: "c",
      grants: { sql: { mappingSetIds: ["ms"], allowedObjects: [STAFF], maxRows: 10 } } as never, question: "Zq7 edge pass how many staff?" });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("how many staff?");
    expect(prompts[0]).not.toContain("edge pass");
  });

  it("masks a value the request trimmed from the first of two answers read together, which is then in the middle", async () => {
    const { platform, people, connector, chats } = catalogSetup({ chat: true });
    await platform.discovery.snapshot(connector.id, people.admin);
    const { request: opened } = platform.semantic.clarifications.open({ subject: "lift", ambiguityType: "unknown_term", question: "What is a lift?", why: "Unknown.", context: { connectorId: connector.id } }, people.admin);
    // The value ends in a tab, which the request trims: the two answers are joined with a space, so masking finds neither.
    holdListed("Zq7 edge pass\t");
    await platform.semantic.answer(opened.id, { kind: "definition", text: "Hard to say, Zq7 edge pass" }, people.admin);
    chats.length = 0;
    await platform.semantic.answer(opened.id, { kind: "definition", text: "Counted daily" }, people.admin);
    expect(chats.join("")).toContain("Counted daily");
    expect(chats.filter((body) => body.includes("edge pass"))).toEqual([]);
  });

  it("masks a query's refusal that did not pass the database driver, before cutting it", async () => {
    const { platform, ask } = catalogSetup();
    // As the guard refuses at the last moment: its words reach the graph as they are.
    platform.sql.run = async () => { throw new PlatformError(409, across(300)); };
    hold(WORD);
    const answer = await ask("How many staff?");
    expect(answer.status).toBe("refused");
    expect(answer.text).toContain("ddd");
    expect(answer.text).not.toMatch(PART);
    expect(JSON.stringify(unscoped(platform.db).all("SELECT * FROM analytics_queries"))).not.toMatch(PART);
  });

  it("masks a number and a key of an audit row's detail, as of a tool's result", () => {
    hold(WORD, "48213377");
    const { platform } = platformFixture();
    const forwarded: unknown[] = [];
    const record = (detail: Record<string, unknown>) => {
      const event = { actor: "system:test", action: "x.y", targetKind: "bot", targetId: "b", outcome: "allowed" as const, detail };
      platform.audit.record(event);
      createAudit({ ...platform.db, writer: "app" }, () => NOW, (row) => forwarded.push(row.detail)).record(event);
      return platform.audit.list({ action: "x.y" })[0]!.detail;
    };
    // Each alone: nothing else in the row holds a value.
    const rows = [
      [{ rows: 48213377, kept: 4821 }, { rows: HELD_SECRET_MASK, kept: 4821 }],
      [{ [WORD]: 1, kept: true }, { [HELD_SECRET_MASK]: 1, kept: true }],
      [{ nested: [{ [`of ${WORD}`]: null }] }, { nested: [{ [`of ${HELD_SECRET_MASK}`]: null }] }],
    ] as const;
    for (const [detail, masked] of rows) expect(record(detail)).toEqual(masked);
    expect(forwarded).toEqual(rows.map(([, masked]) => masked));
  });

  it("masks a tool's fixed words too where they hold a held value", async () => {
    const fixture = platformFixture();
    const { people } = fixture;
    fixture.publish("memory-bot", (config) => { config.access.everyone = true; Object.assign(config.capabilities.longTermMemory, { enabled: true, access: "read_write" }); });
    hold("memory with");
    expect((await callTool(fixture, "memory-bot", people.alice, "memory_forget", { id: "none" })).text).toBe(`No ${HELD_SECRET_MASK} that id that you can delete.`);
  });

  it("repeats no column a plan filters by that spells a held value", () => {
    holdListed(WORD);
    const plan = { mappingSetId: "ms", metric: "staff", filters: [{ column: "zq7_held_passw0rd", values: ["x"] }], time: { preset: "all_time" as const } };
    expect(validatePlan(plan, [{ mappingSetId: "ms", version: 1, name: "Staff", definition }])).toEqual([`${HELD_SECRET_MASK} is not an approved column of ${STAFF}.`]);
  });

  it("offers the planner's model no metric whose synonym writes a held value lower-cased", async () => {
    holdListed(WORD);
    const prompts: string[] = [];
    const model = (async (call: { user: string; parse: (input: unknown) => unknown }) => {
      prompts.push(call.user);
      return { value: call.parse({ metric: "", valueIds: [], timePreset: "none", from: "", to: "", groupBy: "", series: "none", clarification: "" }), model: "m", attempts: 1 };
    }) as unknown as JsonModel;
    const metric = (id: string, name: string, synonym: string) => ({ id, name, description: "", object: STAFF, aggregation: "count" as const, synonyms: [synonym] });
    await planWithSimilarity({ question: "How many?", catalogs: [{ mappingSetId: "ms", version: 1, name: "Staff", definition: { ...definition, metrics: [metric("m_held", "Logins", "zq7heldpassw0rd"), metric("m_near", "Visits", "zq7held")] } }], now: NOW, mode: "ollama", model, previous: null });
    expect(prompts[0]).not.toMatch(/passw0rd|Logins/iu);
    expect(prompts[0]).toContain("Visits");
  });

  it("gives a bot's schema tool no synonym of a column that writes a held value lower-cased", async () => {
    const columns = definition.objects[0]!.columns.map((column) => column.name === "Department" ? { ...column, synonyms: ["zq7heldpassw0rd", "ward"] } : column);
    const setup = catalogSetup({ definition: { objects: [{ ...definition.objects[0]!, columns }] } });
    setup.fixture.publish("schema-bot", (config) => {
      config.access.everyone = true;
      config.capabilities.sqlKnowledge.enabled = true;
      config.capabilities.sqlKnowledge.mappingSetIds = setup.platform.sql.listMappingSets().map(({ id }) => id);
      Object.assign(config.capabilities.sqlExecution, { enabled: true, connectorId: setup.connector.id, mappingSetIds: config.capabilities.sqlKnowledge.mappingSetIds, allowedObjects: [STAFF] });
    }, "analytics");
    holdListed(WORD);
    const schema = await callTool(setup.fixture, "schema-bot", setup.people.alice, "sql_schema", {});
    expect(schema.error).toBe(false);
    expect(schema.text).toContain("ward");
    expect(schema.text).not.toMatch(/passw0rd/iu);
  });

  it("masks the vector database's error of a catalog search before cutting it", async () => {
    const { platform, build, lookUp, vectors } = catalogSetup();
    await build();
    vectors.search = async () => { throw new Error(across(200)); };
    hold(WORD);
    expect((await lookUp("kids")).vectors).toBe("unavailable");
    const written = JSON.stringify([platform.audit.list({ action: "catalog.search" }), platform.valueIndex.status()]);
    expect(written).toContain("ddd");
    expect(written).not.toMatch(PART);
  });

  it("stores nothing of a glossary entry whose name writes a value held while its batch was being embedded", async () => {
    const { semantic, approve, sent, hooks, vectors, embeddings } = glossarySetup();
    await approve({ key: "door", name: "Door", description: "A door.", synonyms: ["zq7heldpassw0rd"] });
    await approve({ key: "gate", name: "Gate", description: "A gate.", synonyms: ["zq7held"] });
    hooks.onEmbed = () => { if (!removals.length) holdListed(WORD); };
    expect(await semantic.index.sync()).toMatchObject({ completed: 1, retryable: 1 });
    // It was sent while nothing held it; nothing made from it is kept, here or in Milvus.
    expect(sent()).toHaveLength(2);
    expect(embeddings().map(({ title, embedding }) => [title, embedding !== null])).toEqual([["Door", false], ["Gate", true]]);
    expect(vectors.rows(MODEL_COLLECTION)).toHaveLength(1);
  });

  it("leaves a document's passages to the exact check while a scrubber cannot list what it holds", async () => {
    const { semantic, people, sent } = glossarySetup();
    semantic.addDocument({ title: "Desk", text: `${"plain words ".repeat(120)}end`, source: "a.md", version: "1" }, people.admin);
    hold(WORD);
    const result = await semantic.index.sync();
    expect(result.retryable).toBe(0);
    expect(sent().length).toBeGreaterThan(1);
  });

  it("looks in an example's pattern only when its question was cut, and then for every stem of a value, as typed or lower-cased", async () => {
    const { semantic, people, sent } = glossarySetup();
    const plan = { mappingSetId: "ms", metric: "staff", filters: [], time: { preset: "all_time" as const } };
    const record = (question: string, metric: string) => semantic.index.recordExample({ question, plan: { ...plan, metric }, status: "verified" }, people.admin);
    // Short, so whole: read as typed, in which another spelling is not recognised.
    record("zq7heldpassw0rd lifts", "short");
    // Cut, holding one stem of a value of two words: not the value.
    record(`${"hoists ".repeat(60)}harbour`, "near");
    // Cut, the value typed lower-case past the cut.
    record(`${"cranes ".repeat(60)}zq7heldpassw0rd`, "held");
    holdListed(WORD, "harbour lantern");
    expect(await semantic.index.sync()).toMatchObject({ completed: 2, retryable: 1 });
    expect(sent().some((text) => text.includes("zq7heldpassw0rd lifts"))).toBe(true);
    expect(sent().some((text) => text.includes("hoists"))).toBe(true);
    expect(sent().filter((text) => text.includes("cranes"))).toEqual([]);
  });
});

// A form too short to tell from ordinary text is left to the exact masking; whole words mean whole words.
describe("how little of a value is looked for respelled", () => {
  it("takes no form under four characters once respelled", () => {
    holdListed("Ab!", " cd\t", "e f");
    expect(["ab", "cd", "e f"].filter(heldWords())).toEqual([]);
    expect(["ab", "m_cd", "e_f"].filter(heldInId())).toEqual([]);
    expect(["cd", "cd is the word", "e  f"].filter(heldCollapsed())).toEqual([]);
    expect(["ab cd", "cd", "e f"].filter(heldStems())).toEqual([]);
    expect(["cd", "the cd"].map(scrubTyped)).toEqual(["cd", "the cd"]);
  });

  it("ends a value of several words where its last word ends", () => {
    holdListed("Blue Sky 42");
    expect(["blue sky 42 now", "blue sky 420", "blue sky 4"].filter(heldWords())).toEqual(["blue sky 42 now"]);
  });

  it("reads a passage with its whitespace collapsed, however it is given", () => {
    holdListed("blue  sky");
    expect(["The blue\n\n sky.", "The blue, sky."].filter(heldCollapsed())).toEqual(["The blue\n\n sky."]);
  });
});

// DECISIONS 102: what these checks hide that holds the value only as letters inside longer words, as masking itself does.
describe("a respelled value found inside longer words", () => {
  it("leaves out a passage that holds a value with its whitespace collapsed inside other words, and embeds one with the words apart", async () => {
    const { semantic, sent, people } = glossarySetup();
    ["We bypass wordsmith rules.", "We pass the word on.", "A password rule."].forEach((text, at) => semantic.addDocument({ title: `Desk ${at}`, text, source: `desk${at}.md`, version: "1" }, people.admin));
    holdListed("pass  word");
    await semantic.index.sync();
    expect(sent().map((text) => /^Desk (\d+) /u.exec(text)![1]!).sort()).toEqual(["1", "2"]);
  });

  it("masks the start of a typed word that begins as a value with a space before it does, as masking does inside a sentence", () => {
    holdListed(" pass");
    expect(scrubTyped("passengers last week")).toBe(`${HELD_SECRET_MASK}engers last week`);
    expect(scrubTyped("how many passengers")).toBe(`how many${HELD_SECRET_MASK}engers`);
    expect(scrubTyped("compass readings")).toBe("compass readings");
  });
});

describe("a typed text spacing a held value otherwise (CONTINUE C2)", () => {
  it.each([
    ["one space where the value has two", "Zq7Held  Passw0rd", "Zq7Held Passw0rd"],
    ["a tab where the value has two spaces", "Zq7Held  Passw0rd", "Zq7Held\tPassw0rd"],
    ["two spaces where the value has one", "Zq7Held Passw0rd (88)", "Zq7Held  Passw0rd (88)"],
    ["a line break and a no-break space", "Zq7Held Passw0rd (88)", "Zq7Held\nPassw0rd (88)"],
    ["other spacing, without the spaces at the value's ends", " Zq7Held  Passw0rd ", "Zq7Held Passw0rd"],
  ])("masks it: %s", (_how, value, typed) => {
    holdAsServer(value);
    expect(scrubTyped(`is ${typed} the login for ${typed}?`)).toBe(`is ${HELD_SECRET_MASK} the login for ${HELD_SECRET_MASK}?`);
  });

  it("masks it as one with a value it overlaps, and across two answers read together", () => {
    holdAsServer("Zq7Held  Passw0rd", "Passw0rd-Harbour-8812");
    expect(scrubTyped("see Zq7Held Passw0rd-Harbour-8812 now")).toBe(`see ${HELD_SECRET_MASK} now`);
    expect(scrubTypedTogether(["the code is Zq7Held", "Passw0rd today"])).toBe(`the code is ${HELD_SECRET_MASK} today`);
  });

  it("leaves a text that parts the value where it has no space, or writes only part of it", () => {
    holdAsServer("Zq7Held  Passw0rd");
    for (const typed of ["Zq 7Held Passw0rd", "Zq7Held and Passw0rd", "Zq7HeldPassw0rd", "Passw0rd Zq7Held"]) expect(scrubTyped(typed)).toBe(typed);
  });

  it("sends the chat model no part of it", async () => {
    holdAsServer("Zq7Held  Passw0rd");
    const { ask, chats } = catalogSetup({ chat: true });
    await ask("How many staff with login Zq7Held Passw0rd?");
    expect(chats.length).toBeGreaterThan(0);
    expect(chats.filter((body) => /zq7held|passw0rd/iu.test(body))).toEqual([]);
  });
});
