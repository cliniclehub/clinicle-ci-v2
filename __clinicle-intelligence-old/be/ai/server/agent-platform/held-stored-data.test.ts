// The agent platform's search data stored before a value was held (DECISIONS 107), and texts cut to a length before a
// value was held, which keep its first part at the cut (DECISIONS 108). Each test holds synthetic values the way the
// server's scrubbers do (saved forms; one-time codes apart) and reads what the in-memory Milvus, the platform database
// and the views give back. No real Milvus or Ollama.
import { createHash } from "node:crypto";

import { afterEach, describe, expect, it } from "vitest";

import type { SqlMappingDefinition } from "../../shared/agent-platform.ts";
import { addHeldSecretScrubber, HELD_SECRET_MASK, maskHeld, readCut, scrubHeldCut } from "../../shared/redact.ts";
import { holdsAny } from "../held-stored.ts";
import { CATALOG_COLLECTION_PREFIX } from "./analytics/value-index.ts";
import type { PlatformDb } from "./db.ts";
import { heldInId } from "./held-spellings.ts";
import { callTool, platformFixture, recordingDriver, unscoped } from "./platform.testkit.ts";
import { memoryVectorStore } from "./vector-store.testkit.ts";
import { collectionFor } from "./vector-store.ts";

const NOW = Date.UTC(2026, 10, 27, 6, 0, 0);
const EMBED_MODEL = "qwen3-embedding:0.6b";
const SECRET = "Zq7wXpass";
/** The first six characters of SECRET: what a cut may leave of it. */
const START = SECRET.slice(0, 6);

const removals: Array<() => void> = [];
afterEach(() => { while (removals.length) removals.pop()!(); });
function hold(forms: string[], codes: string[] = []) {
  let generation = 1;
  const texts = () => ({ forms, codes });
  const remove = addHeldSecretScrubber((text) => maskHeld(text, [texts()]), () => ({ generation, holds: forms.length + codes.length > 0, forms: [...forms, ...codes] }), texts);
  removals.push(remove);
  return () => { generation += 1; remove(); };
}
const purge = (platform: { purgeHeldStored(holds: (value: unknown) => boolean): Promise<void> }, ...forms: string[]) => platform.purgeHeldStored(holdsAny(forms));

// ---- The catalog search index ----

const STAFF = "dbo.vw_Staff";
const definition: SqlMappingDefinition = {
  domain: "Clinic",
  objects: [{ name: STAFF, description: "One row per staff account", columns: [
    { name: "StaffKey", description: "", role: "identifier" }, { name: "UserRole", description: "What the account may do", role: "dimension" },
    { name: "Department", description: "", role: "dimension" },
  ] }],
  entities: [], relationships: [], definitions: [], statusMappings: [], templates: [],
  metrics: [{ id: "staff", name: "Staff", description: "Every staff account", object: STAFF, aggregation: "count", synonyms: ["users"] }],
  values: [
    { id: "role_administrator", object: STAFF, column: "UserRole", canonical: "Administrator", aliases: [] },
    { id: "dept_pediatrics", object: STAFF, column: "Department", canonical: "Pediatrics", aliases: [] },
  ],
};
const catalogHash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 40);
const vectorOf = (text: string) => Array.from(createHash("sha256").update(text).digest().subarray(0, 8), (byte) => byte / 255 + 0.01);

function catalogSetup(options: { definition?: Partial<SqlMappingDefinition> } = {}) {
  const sent: string[] = [];
  const send: typeof fetch = async (url, init) => {
    if (!String(url).endsWith("/api/embed")) throw new Error(`unexpected request to ${String(url)}`);
    const body = JSON.parse(String(init?.body)) as { input: string[] };
    sent.push(...body.input);
    return Response.json({ embeddings: body.input.map(vectorOf) });
  };
  const vectors = memoryVectorStore();
  const { platform, people } = platformFixture({ now: () => NOW, fetch: send, vectorStore: vectors });
  const connector = platform.sql.saveConnector({ name: "Clinic", host: "sql.clinic.test", database: "Clinic", username: "reader", password: "x" }, people.admin);
  const draft = platform.sql.saveMappingSet({ connectorId: connector.id, name: "Staff", definition: { ...definition, ...options.definition }, audience: { everyone: true, teams: [], people: [] } }, people.admin);
  platform.sql.approveMappingSet(draft.id, people.admin);
  platform.analyticsSettings.save({ ollamaUrl: "http://127.0.0.1:11434", model: "", planner: "deterministic", timeoutMs: 10_000, embeddingModel: EMBED_MODEL }, people.admin);
  const local = () => new Set(unscoped(platform.db).all<{ text_hash: string }>("SELECT text_hash FROM catalog_vectors").map(({ text_hash }) => text_hash));
  const milvus = () => new Set(vectors.rows(collectionFor(CATALOG_COLLECTION_PREFIX, EMBED_MODEL)).map(({ entry }) => entry));
  return { platform, people, draft, vectors, sent, local, milvus, build: () => platform.valueIndex.build(draft.id, people.admin) };
}

describe("catalog vectors stored before their value was held", () => {
  it("are deleted here and in Milvus, and the index leaves the entry out until the value is let go", async () => {
    const { platform, build, local, milvus, sent } = catalogSetup();
    await build();
    const pediatrics = catalogHash("department: Pediatrics");
    const admin = catalogHash("user role: Administrator");
    expect(local().has(pediatrics) && milvus().has(pediatrics)).toBe(true);
    const release = hold(["Pediatrics"]);
    await purge(platform, "Pediatrics");
    expect(local().has(pediatrics)).toBe(false);
    expect(milvus().has(pediatrics)).toBe(false);
    expect(local().has(admin) && milvus().has(admin)).toBe(true);
    // The normal indexing builds the rest again and leaves the held entry to its words.
    const before = sent.length;
    await build();
    expect(sent.slice(before).some((text) => text.includes("Pediatrics"))).toBe(false);
    expect(milvus().has(pediatrics)).toBe(false);
    release();
    await build();
    expect(local().has(pediatrics) && milvus().has(pediatrics)).toBe(true);
  });

  it("are kept while Milvus is down, and deleted on the next try", async () => {
    const { platform, build, local, vectors } = catalogSetup();
    await build();
    const pediatrics = catalogHash("department: Pediatrics");
    hold(["Pediatrics"]);
    vectors.state.down = true;
    await expect(purge(platform, "Pediatrics")).rejects.toThrow();
    expect(local().has(pediatrics)).toBe(true);
    vectors.state.down = false;
    await purge(platform, "Pediatrics");
    expect(local().has(pediatrics)).toBe(false);
  });

  it("are left alone when no entry holds a held value", async () => {
    const { platform, build, local, milvus } = catalogSetup();
    await build();
    const before = [local(), milvus()];
    hold(["Unrelated-saved-1"]);
    await purge(platform, "Unrelated-saved-1");
    expect([local(), milvus()]).toEqual(before);
  });
});

// ---- The glossary index ----

const MODEL_COLLECTION = "semantic_glossary_qwen3_embedding_0_6b";
const LIFT = { key: "completed_lift", name: "Completed lift", description: "A 0 to 1 change of State for one LatchID.", synonyms: ["lift count"] };
const WIFI = { key: "guest_wifi", name: "Guest wifi", description: `The guest wifi password is ${SECRET}.`, synonyms: ["wifi"] };

function glossarySetup(options: { sqlDriver?: ReturnType<typeof recordingDriver> } = {}) {
  const sent: string[] = [];
  const send = (async (url: string | URL | Request, init?: RequestInit) => {
    if (!String(url).endsWith("/api/embed")) throw new Error(`unexpected request to ${String(url)}`);
    const body = JSON.parse(String(init?.body)) as { input: string[] };
    sent.push(...body.input);
    return Response.json({ embeddings: body.input.map((text) => /lift|latch/iu.test(text) ? [1, 0.05, 0] : [0, 0.05, 1]) });
  }) as typeof fetch;
  const clock = { now: NOW };
  const vectors = memoryVectorStore();
  const fixture = platformFixture({ now: () => clock.now, fetch: send, vectorStore: vectors, ...(options.sqlDriver ? { sqlDriver: options.sqlDriver } : {}) });
  const { platform, people } = fixture;
  platform.analyticsSettings.save({ ollamaUrl: "http://127.0.0.1:11434", model: "", planner: "deterministic", timeoutMs: 10_000, embeddingModel: EMBED_MODEL }, people.admin);
  const { semantic } = platform;
  const approve = async (body: Record<string, unknown>) => {
    const proposed = semantic.propose("concept", body, people.admin, { submit: true });
    return (await semantic.decideDefinition(proposed.id, proposed.version, true, people.admin)).definition;
  };
  const row = (title: string) => unscoped(platform.db).get<{ body: string; embedding: Uint8Array | null; vector_hash: string | null }>("SELECT body, embedding, vector_hash FROM semantic_index WHERE title = ?", title);
  return { platform, people, semantic, vectors, clock, approve, row, sent, refs: () => vectors.rows(MODEL_COLLECTION).map(({ ref }) => ref).sort() };
}

describe("glossary vectors stored before their value was held", () => {
  it("are deleted here and in Milvus; the entry is still found by its words and embedded again once the value is let go", async () => {
    const { platform, semantic, approve, row, refs, people, clock } = glossarySetup();
    const wifi = await approve(WIFI);
    const lift = await approve(LIFT);
    await semantic.index.sync();
    expect(refs()).toEqual([lift.id, wifi.id].sort());
    const release = hold([SECRET]);
    await purge(platform, SECRET);
    expect(refs()).toEqual([lift.id]);
    expect(row("Guest wifi")).toMatchObject({ embedding: null, vector_hash: null });
    expect(row("Completed lift")!.embedding).not.toBeNull();
    expect((await semantic.resolve("guest wifi", people.alice)).hits[0]).toMatchObject({ title: "Guest wifi", how: "exact" });
    // Its job waits while the value is held, as any held entry's does.
    expect(await semantic.index.sync({ force: true })).toMatchObject({ completed: 0, retryable: 1 });
    release();
    clock.now += 60_000;
    expect(await semantic.index.sync()).toMatchObject({ completed: 1 });
    expect(refs()).toEqual([lift.id, wifi.id].sort());
  });

  it("are kept, with everything here, while Milvus is down", async () => {
    const { platform, semantic, approve, row, vectors } = glossarySetup();
    await approve(WIFI);
    await semantic.index.sync();
    hold([SECRET]);
    vectors.state.down = true;
    await expect(purge(platform, SECRET)).rejects.toThrow();
    expect(row("Guest wifi")!.vector_hash).not.toBeNull();
    vectors.state.down = false;
    await purge(platform, SECRET);
    expect(row("Guest wifi")).toMatchObject({ embedding: null, vector_hash: null });
  });

  it("of an explanation cut before its value was held are deleted, and the entry is embedded again with that part hidden", async () => {
    const { platform, people, semantic, approve, row, refs, sent } = glossarySetup();
    const connector = platform.sql.saveConnector({ name: "Clinic", host: "sql.clinic.test", database: "Clinic", username: "reader", password: "x" }, people.admin);
    await platform.discovery.snapshot(connector.id, people.admin);
    await approve({ key: "door_code", name: "Door code", description: "The code of the front door.", synonyms: [] });
    // The interpreter cuts the explanation of a missing source to 500 characters.
    const missing = `${"m".repeat(500 - START.length - 1)} ${START}`;
    const blocked = semantic.propose("mapping", { conceptKey: "door_code", connectorId: connector.id, object: "dbo.vw_DeliveryDaily", role: "measure", missing }, people.admin, { submit: true });
    expect(blocked.status).toBe("blocked");
    await semantic.index.sync();
    expect(refs()).toContain(blocked.id);
    hold([SECRET]);
    await purge(platform, SECRET);
    expect(refs()).not.toContain(blocked.id);
    const shown = `${"m".repeat(500 - START.length - 1)} ${HELD_SECRET_MASK}`;
    expect(row("door code")!.body).toBe(shown);
    const before = sent.length;
    await semantic.index.sync({ force: true });
    expect(sent.slice(before)).toEqual([`door code. ${shown}`]);
    expect(refs()).toContain(blocked.id);
  });

  it("of a description the registry reads unchanged are kept", async () => {
    const { platform, semantic, approve, refs } = glossarySetup();
    const lift = await approve(LIFT);
    await semantic.index.sync();
    hold([SECRET]);
    await purge(platform, SECRET);
    expect(refs()).toEqual([lift.id]);
  });
});

// ---- Texts cut before a value was held ----

describe("a held value's first part at a cut", () => {
  it("is masked where at least its first six characters end the text, with a value running into them", () => {
    hold([SECRET, "Other-1-keyZ"], ["48291377"]);
    expect(scrubHeldCut(`abc ${START}`)).toBe(`abc ${HELD_SECRET_MASK}`);
    expect(scrubHeldCut(`abc ${SECRET.slice(0, 8)}`)).toBe(`abc ${HELD_SECRET_MASK}`);
    expect(scrubHeldCut(`abc Other-1-keyZ ${START}`)).toBe(`abc ${HELD_SECRET_MASK} ${HELD_SECRET_MASK}`);
    // "keyZq7wXp" ends with START; "Other-1-keyZ" runs into it and goes with it.
    expect(scrubHeldCut("abc Other-1-keyZq7wXp")).toBe(`abc ${HELD_SECRET_MASK}`);
    expect(scrubHeldCut(`abc ${SECRET.slice(0, 5)}`)).toBeNull();
    expect(scrubHeldCut(`abc ${START} def`)).toBeNull();
    // A one-time code is not looked for so.
    expect(scrubHeldCut("abc 482913")).toBeNull();
    expect(scrubHeldCut("ordinary words at the end")).toBeNull();
  });

  it("is masked only in a text that reached the length it was cut to", () => {
    hold([SECRET]);
    const at = (length: number) => `${"x".repeat(length - START.length)}${START}`;
    expect(readCut(at(200), 200)).toBe(`${"x".repeat(194)}${HELD_SECRET_MASK}`);
    expect(readCut(at(199), 200)).toBe(at(199));
    expect(readCut(undefined, 200)).toBeUndefined();
  });

  it("is left as it is while nothing is held", () => {
    expect(scrubHeldCut(`abc ${START}`)).toBeNull();
    hold([]);
    expect(scrubHeldCut(`abc ${START}`)).toBeNull();
  });

  it("is masked in a definition's description the interpreter cut, as the registry reads it", async () => {
    const { semantic, approve } = glossarySetup();
    const cut = await approve({ key: "door_code", name: "Door code", description: `${"d".repeat(994)}${START}`, synonyms: [] });
    const short = await approve({ key: "gate_code", name: "Gate code", description: `${"d".repeat(993)}${START}`, synonyms: [] });
    hold([SECRET]);
    expect((semantic.registry.get(cut.id)!.body as { description: string }).description).toBe(`${"d".repeat(994)}${HELD_SECRET_MASK}`);
    expect((semantic.registry.get(short.id)!.body as { description: string }).description).toBe(`${"d".repeat(993)}${START}`);
  });

  it("is masked in a metric's description the interpreter cut, as the registry reads it", async () => {
    const { platform, people, semantic } = glossarySetup();
    const connector = platform.sql.saveConnector({ name: "Clinic", host: "sql.clinic.test", database: "Clinic", username: "reader", password: "x" }, people.admin);
    await platform.discovery.snapshot(connector.id, people.admin);
    const proposed = semantic.propose("metric", { conceptKey: "deliveries", connectorId: connector.id,
      metric: { id: "deliveries", name: "Deliveries", description: `${"d".repeat(994)}${START}`, object: "dbo.vw_DeliveryDaily", aggregation: "count" } }, people.admin);
    hold([SECRET]);
    expect((semantic.registry.get(proposed.id)!.body as { metric: { description: string } }).metric.description).toBe(`${"d".repeat(994)}${HELD_SECRET_MASK}`);
  });

  it("is masked in a column description SQL Server cut, as a snapshot is read", async () => {
    const driver = recordingDriver();
    driver.discover = async () => [{ name: "dbo.vw_Doors", type: "view", description: `${"o".repeat(1994)}${START}`, columns: [
      { name: "Code", type: "nvarchar", description: `${"c".repeat(1994)}${START}` }, { name: "Room", type: "nvarchar", description: `${"r".repeat(1993)}${START}` },
    ] }];
    const { platform, people } = glossarySetup({ sqlDriver: driver });
    const connector = platform.sql.saveConnector({ name: "Doors", host: "sql.clinic.test", database: "Doors", username: "reader", password: "x" }, people.admin);
    await platform.discovery.snapshot(connector.id, people.admin);
    hold([SECRET]);
    const [object] = platform.discovery.latest(connector.id)!.objects;
    expect(object!.description).toBe(`${"o".repeat(1994)}${HELD_SECRET_MASK}`);
    expect(object!.columns.map(({ description }) => description)).toEqual([`${"c".repeat(1994)}${HELD_SECRET_MASK}`, `${"r".repeat(1993)}${START}`]);
  });

  it("is masked in a catalog's descriptions as long as the catalog keeps, as the catalog is read", () => {
    const columns = [...definition.objects[0]!.columns];
    columns[1] = { ...columns[1]!, description: `${"u".repeat(494)}${START}` };
    columns[2] = { ...columns[2]!, description: `${"p".repeat(493)}${START}` };
    const { platform, draft } = catalogSetup({ definition: {
      objects: [{ ...definition.objects[0]!, description: `${"v".repeat(994)}${START}`, columns }],
      metrics: [{ ...definition.metrics![0]!, description: `${"m".repeat(994)}${START}` }],
    } });
    hold([SECRET]);
    const read = platform.sql.approvedMappingSet(draft.id)!.definition;
    expect(read.objects[0]!.description).toBe(`${"v".repeat(994)}${HELD_SECRET_MASK}`);
    expect(read.objects[0]!.columns.map(({ description }) => description)).toEqual(["", `${"u".repeat(494)}${HELD_SECRET_MASK}`, `${"p".repeat(493)}${START}`]);
    expect(read.metrics![0]!.description).toBe(`${"m".repeat(994)}${HELD_SECRET_MASK}`);
  });

  it("is masked in an action's title cut to 200 characters, as the action is read", () => {
    const { platform, people } = platformFixture();
    const tool = platform.actions.saveTool({ name: "Hook", kind: "webhook", url: "http://127.0.0.1:9/hook" }, people.admin);
    const long = platform.actions.request(people.alice, "b", tool.id, { title: `${"t".repeat(194)}${SECRET}`, detail: "" });
    const short = platform.actions.request(people.alice, "b", tool.id, { title: `${"t".repeat(150)}${START}`, detail: "" });
    hold([SECRET]);
    expect(platform.actions.get(long.id)!.summary).toBe(`${"t".repeat(194)}${HELD_SECRET_MASK}`);
    expect(platform.actions.get(short.id)!.summary).toBe(`${"t".repeat(150)}${START}`);
  });

  it("is masked in a document's title cut to 120 characters, in what a search shows, and such a passage gets no vector", async () => {
    const { semantic, people, platform, refs } = glossarySetup();
    semantic.addDocument({ title: `${"T".repeat(114)}${SECRET} manual`, text: "Latches go up at the gate.", source: "doors.md", version: "2" }, people.admin);
    hold([SECRET]);
    const [hit] = (await semantic.resolve("latches gate", people.admin)).hits;
    expect(hit!.title).toBe(`${"T".repeat(114)}${HELD_SECRET_MASK} (2)`);
    await semantic.index.sync({ force: true });
    expect(refs()).toEqual([]);
    expect(unscoped(platform.db).get<{ vector_hash: string | null }>("SELECT vector_hash FROM semantic_index WHERE kind = 'document'")!.vector_hash).toBeNull();
  });

  it("is found in an id cut to 60 characters, spelled as an id", () => {
    hold(["Zq7-wX_pass"]);
    const spelled = heldInId();
    expect(spelled(`${"a".repeat(53)}_zq7_w`)).toBe(false);
    expect(spelled(`${"a".repeat(52)}_zq7_wxp`)).toBe(true);
    expect(spelled(`${"a".repeat(51)}_zq7_wxp`)).toBe(false);
    expect(spelled(`${"a".repeat(45)}_zq7_wxp_${"b".repeat(6)}`)).toBe(false);
  });
});

// ---- Review round: what the server saves back, and cuts the first round missed ----

describe("a catalog the server saves again while a value is held", () => {
  const DELIVERY = "dbo.vw_DeliveryDaily";
  const cutDescription = `${"m".repeat(994)}${START}`;
  const deliveryCatalog: SqlMappingDefinition = {
    domain: "Messaging",
    objects: [{ name: DELIVERY, description: "Daily delivery statistics", columns: [{ name: "Day", description: "", role: "time" }, { name: "Delivered", description: "", role: "measure" }],
      rowFilter: { column: "TenantId", source: "workspace" } }],
    entities: [], relationships: [], definitions: [], statusMappings: [], templates: [], values: [],
    metrics: [{ id: "days", name: "Days", description: cutDescription, object: DELIVERY, aggregation: "count", synonyms: ["day count"] }],
  };
  const stored = (platform: { db: PlatformDb }, id: string) =>
    unscoped(platform.db).all<{ version: number; definition_json: string }>("SELECT version, definition_json FROM sql_mapping_sets WHERE id = ? ORDER BY version", id)
      .map(({ version, definition_json }) => [version, definition_json.includes(cutDescription), definition_json.includes(HELD_SECRET_MASK)]);

  it("keeps the stored text when an alias is approved into a draft", () => {
    const { platform, people } = platformFixture({ now: () => NOW, vectorStore: memoryVectorStore() });
    const connector = platform.sql.saveConnector({ name: "Clinic", host: "sql.clinic.test", database: "Clinic", username: "reader", password: "x" }, people.admin);
    const first = platform.sql.saveMappingSet({ connectorId: connector.id, name: "Delivery", definition: deliveryCatalog, audience: { everyone: true, teams: [], people: [] } }, people.admin);
    platform.sql.approveMappingSet(first.id, people.admin);
    platform.sql.saveMappingSet({ connectorId: connector.id, name: "Delivery v2", definition: deliveryCatalog, audience: { everyone: true, teams: [], people: [] } }, people.admin, first.id);
    const release = hold([SECRET]);
    platform.db.run("INSERT INTO alias_suggestions (workspace_id, mapping_set_id, kind, ref, phrase, label, score, how, status, first_at, last_at) VALUES (?, ?, 'metric', 'days', 'headcount', 'Days', 1, 'vector', 'suggested', ?, ?)", platform.workspaceId, first.id, NOW, NOW);
    platform.valueIndex.decideSuggestion({ mappingSetId: first.id, kind: "metric", ref: "days", phrase: "headcount" }, true, people.admin);
    expect(stored(platform, first.id)).toEqual([[1, true, false], [2, true, false]]);
    // Read out while held, it is masked; once let go, the catalog reads as it was saved.
    expect(platform.sql.mappingSet(first.id)!.definition.metrics![0]).toMatchObject({ description: `${"m".repeat(994)}${HELD_SECRET_MASK}`, synonyms: ["day count", "headcount"] });
    release();
    expect(platform.sql.mappingSet(first.id)!.definition.metrics![0]!.description).toBe(cutDescription);
  });

  it("keeps the stored text when an approved metric is published into it, and taken out again", async () => {
    const { platform, people, semantic } = glossarySetup();
    const connector = platform.sql.saveConnector({ name: "Clinic", host: "sql.clinic.test", database: "Clinic", username: "reader", password: "x" }, people.admin);
    await platform.discovery.snapshot(connector.id, people.admin);
    const first = platform.sql.saveMappingSet({ connectorId: connector.id, name: "Delivery", definition: deliveryCatalog, audience: { everyone: true, teams: [], people: [] } }, people.admin);
    platform.sql.approveMappingSet(first.id, people.admin);
    hold([SECRET]);
    const proposed = semantic.propose("metric", { conceptKey: "delivered", connectorId: connector.id,
      metric: { id: "delivered", name: "Delivered", description: "Messages delivered", object: DELIVERY, aggregation: "sum", column: "Delivered" } }, people.admin, { submit: true });
    await semantic.decideDefinition(proposed.id, proposed.version, true, people.admin);
    expect(platform.sql.approvedMappingSet(first.id)!.definition.metrics!.map(({ id }) => id)).toEqual(["days", "delivered"]);
    expect(stored(platform, first.id)).toEqual([[1, true, false], [2, true, false]]);
    semantic.registry.deprecate(proposed.id, people.admin);
    expect(platform.sql.approvedMappingSet(first.id)!.definition.metrics!.map(({ id }) => id)).toEqual(["days"]);
    expect(stored(platform, first.id)).toEqual([[1, true, false], [2, true, false], [3, true, false]]);
  });

  it("keeps the stored text when a metadata proposal is accepted into it", async () => {
    const { platform, people } = platformFixture({ now: () => NOW, jsonModel: async <T>(call: { parse: (value: unknown) => unknown }) => ({ value: call.parse({
      objectDescription: "Deliveries", grain: "one day", warnings: [],
      columns: [{ name: "Delivered", description: "Messages delivered", role: "measure", synonyms: [], observedValues: [], unresolvedQuestions: [] }],
      candidateMetrics: [],
    }) as T, model: "fake-model", attempts: 1 }) });
    const connector = platform.sql.saveConnector({ name: "Clinic", host: "sql.clinic.test", database: "Clinic", username: "reader", password: "x" }, people.admin);
    const { snapshot } = await platform.discovery.snapshot(connector.id, people.admin);
    const first = platform.sql.saveMappingSet({ connectorId: connector.id, name: "Delivery", definition: deliveryCatalog, audience: { everyone: true, teams: [], people: [] } }, people.admin);
    const proposal = await platform.metadataAgent.propose(snapshot.id, DELIVERY, people.admin);
    hold([SECRET]);
    platform.metadataAgent.accept(proposal.id, people.admin, { mappingSetId: first.id, rowFilter: { column: "TenantId", source: "workspace" } });
    expect(stored(platform, first.id)).toEqual([[1, true, false]]);
  });
});

describe("cuts the first round missed", () => {
  it("a catalog vector made from a text holding the whole value is deleted, though the catalog reads its cut end masked", async () => {
    const head = `The wifi is ${SECRET}. `;
    const description = `${head}${"m".repeat(1000 - head.length - START.length)}${START}`;
    const { platform, build, local, milvus } = catalogSetup({ definition: { metrics: [{ ...definition.metrics![0]!, description }] } });
    await build();
    const raw = catalogHash(`metric: Staff. ${description}`.slice(0, 400));
    expect(local().has(raw) && milvus().has(raw)).toBe(true);
    hold([SECRET]);
    await purge(platform, SECRET);
    expect(local().has(raw)).toBe(false);
    expect(milvus().has(raw)).toBe(false);
  });

  it("a glossary hit's text cut to 400 characters hides a held value's first part there", async () => {
    const { semantic, approve, people } = glossarySetup();
    await approve({ key: "guest_wifi", name: "Guest wifi", description: `${"x".repeat(394)}${SECRET} and more words after it`, synonyms: [] });
    await approve({ key: "front_desk", name: "Front desk", description: `${"x".repeat(394)}Zq7wX and more words after it`, synonyms: [] });
    await approve({ key: "back_door", name: "Back door", description: `${"x".repeat(394)}${START} and more words after it`, synonyms: [] });
    await approve({ key: "side_gate", name: "Side gate", description: `${"x".repeat(397)}${SECRET} and more words after it`, synonyms: [] });
    hold([SECRET]);
    const hits = (await semantic.resolve("guest wifi", people.alice)).hits;
    expect(hits.find(({ title }) => title === "Guest wifi")!.text).toBe(`${"x".repeat(394)}${HELD_SECRET_MASK}`);
    const desk = (await semantic.resolve("front desk", people.alice)).hits.find(({ title }) => title === "Front desk")!;
    expect(desk.text).toBe(`${"x".repeat(394)}Zq7wX `);
    // Its first six characters at the cut, though the text goes on with other words.
    expect((await semantic.resolve("back door", people.alice)).hits.find(({ title }) => title === "Back door")!.text).toBe(`${"x".repeat(394)}${HELD_SECRET_MASK}`);
    // The whole value across the cut: masked before it, so not even three characters of it are left.
    expect((await semantic.resolve("side gate", people.alice)).hits.find(({ title }) => title === "Side gate")!.text).toBe(`${"x".repeat(397)}${HELD_SECRET_MASK.slice(0, 3)}`);
  });

  it("a follow-up's title cut to 200 and detail cut to 4,000 characters hide a held value's first part there", async () => {
    const { platform, people } = platformFixture({ now: () => NOW });
    const tool = platform.actions.saveTool({ name: "Remind", kind: "follow_up" }, people.admin);
    const cut = platform.actions.request(people.alice, "b", tool.id, { title: `${"t".repeat(194)}${SECRET}`, detail: `${"d".repeat(3994)}${SECRET}` });
    const short = platform.actions.request(people.alice, "b", tool.id, { title: `${"t".repeat(150)}${START}`, detail: `${"d".repeat(3000)}${START}` });
    for (const { id } of [cut, short]) { platform.actions.decide(id, people.alice, true); await platform.actions.execute(id); }
    hold([SECRET]);
    const follow = Object.fromEntries(platform.actions.followUps(people.alice).map((row) => [row.id, row]));
    expect(follow[cut.id]).toMatchObject({ title: `${"t".repeat(194)}${HELD_SECRET_MASK}`, detail: `${"d".repeat(3994)}${HELD_SECRET_MASK}` });
    expect(follow[short.id]).toMatchObject({ title: `${"t".repeat(150)}${START}`, detail: `${"d".repeat(3000)}${START}` });
  });

  it("a catalog metric description the metadata agent cut to 500 characters hides a held value's first part there", () => {
    const { platform, draft } = catalogSetup({ definition: { metrics: [
      { ...definition.metrics![0]!, description: `${"m".repeat(494)}${START}` },
      { ...definition.metrics![0]!, id: "staff_b", name: "Staff B", description: `${"m".repeat(493)}${START}` },
    ] } });
    hold([SECRET]);
    expect(platform.sql.approvedMappingSet(draft.id)!.definition.metrics!.map(({ description }) => description)).toEqual([`${"m".repeat(494)}${HELD_SECRET_MASK}`, `${"m".repeat(493)}${START}`]);
  });

  it("a cut text whose last whitespace was trimmed away hides a held value's first part there", () => {
    hold(["correct horse", "Summer2024!"]);
    // Cut at 1,000 in "correct horse", then trimmed: 999 characters.
    expect(readCut(`${"a".repeat(992)}correct`, 1000, { trimmed: true })).toBe(`${"a".repeat(992)}${HELD_SECRET_MASK}`);
    // Two characters short: the cut was not after "correct".
    expect(readCut(`${"a".repeat(991)}correct`, 1000, { trimmed: true })).toBe(`${"a".repeat(991)}correct`);
    // "Summer" goes on with "2", not with whitespace that a trim takes.
    expect(readCut(`${"a".repeat(993)}Summer`, 1000, { trimmed: true })).toBe(`${"a".repeat(993)}Summer`);
    // Only where a trim follows the cut.
    expect(readCut(`${"a".repeat(992)}correct`, 1000)).toBe(`${"a".repeat(992)}correct`);
    // Longer than the cut: never cut there.
    expect(readCut(`${"a".repeat(994)}Summer`, 500)).toBe(`${"a".repeat(994)}Summer`);
  });

  it("is masked so in a registry description and a catalog description, which saving trims", async () => {
    const { semantic, approve, platform, people } = glossarySetup();
    const concept = await approve({ key: "door_code", name: "Door code", description: "The code of the front door.", synonyms: [] });
    const connector = platform.sql.saveConnector({ name: "Clinic", host: "sql.clinic.test", database: "Clinic", username: "reader", password: "x" }, people.admin);
    const set = platform.sql.saveMappingSet({ connectorId: connector.id, name: "Staff", audience: { everyone: true, teams: [], people: [] },
      definition: { ...definition, metrics: [{ ...definition.metrics![0]!, description: "Every staff account" }] } }, people.admin);
    hold(["correct horse"]);
    // Stored as the interpreter's and the metadata agent's cuts left them, then trimmed.
    unscoped(platform.db).run("UPDATE semantic_definitions SET body_json = json_set(body_json, '$.description', ?) WHERE id = ?", `${"a".repeat(992)}correct`, concept.id);
    unscoped(platform.db).run("UPDATE sql_mapping_sets SET definition_json = json_set(definition_json, '$.metrics[0].description', ?) WHERE id = ?", `${"m".repeat(492)}correct`, set.id);
    expect((semantic.registry.get(concept.id)!.body as { description: string }).description).toBe(`${"a".repeat(992)}${HELD_SECRET_MASK}`);
    expect(platform.sql.mappingSet(set.id)!.definition.metrics![0]!.description).toBe(`${"m".repeat(492)}${HELD_SECRET_MASK}`);
  });
});

describe("cuts the second review found", () => {
  const cutDefinition = (overrides: { grain?: string; name?: string; column?: string; metric?: string } = {}): Partial<SqlMappingDefinition> => {
    const columns = [...definition.objects[0]!.columns];
    if (overrides.column !== undefined) columns[1] = { ...columns[1]!, description: overrides.column };
    return {
      objects: [{ ...definition.objects[0]!, ...(overrides.grain !== undefined ? { grain: overrides.grain } : {}), columns }],
      metrics: [{ ...definition.metrics![0]!, ...(overrides.name !== undefined ? { name: overrides.name } : {}), ...(overrides.metric !== undefined ? { description: overrides.metric } : {}) }],
    };
  };
  function schemaSetup(overrides: Parameters<typeof cutDefinition>[0]) {
    const fixture = platformFixture({ now: () => NOW, vectorStore: memoryVectorStore() });
    const { platform, people } = fixture;
    const connector = platform.sql.saveConnector({ name: "Clinic", host: "sql.clinic.test", database: "Clinic", username: "reader", password: "x" }, people.admin);
    const draft = platform.sql.saveMappingSet({ connectorId: connector.id, name: "Staff", definition: { ...definition, ...cutDefinition(overrides) }, audience: { everyone: true, teams: [], people: [] } }, people.admin);
    platform.sql.approveMappingSet(draft.id, people.admin);
    fixture.publish("schema-bot", (config) => {
      config.access.everyone = true;
      config.capabilities.sqlKnowledge.enabled = true;
      config.capabilities.sqlKnowledge.mappingSetIds = [draft.id];
      Object.assign(config.capabilities.sqlExecution, { enabled: true, connectorId: connector.id, mappingSetIds: [draft.id], allowedObjects: [STAFF] });
    }, "analytics");
    return { schema: async () => JSON.parse((await callTool(fixture, "schema-bot", people.alice, "sql_schema", {})).text) as Array<SqlMappingDefinition & { id: string }> };
  }

  it("the bot's sql_schema tool shows the catalog as it is read out: a held value's first part at a cut is masked", async () => {
    const { schema } = schemaSetup({ metric: `${"m".repeat(994)}${START}`, column: `${"u".repeat(494)}${START}`, grain: `${"g".repeat(194)}${START}`, name: `${"n".repeat(94)}${START}` });
    const plain = (await schema())[0]!;
    // Nothing held: as stored.
    expect(plain.metrics![0]).toMatchObject({ description: `${"m".repeat(994)}${START}`, name: `${"n".repeat(94)}${START}` });
    expect(plain.objects[0]).toMatchObject({ grain: `${"g".repeat(194)}${START}` });
    expect(plain.objects[0]!.columns[1]!.description).toBe(`${"u".repeat(494)}${START}`);
    hold([SECRET]);
    const shown = (await schema())[0]!;
    expect(shown.metrics![0]).toMatchObject({ description: `${"m".repeat(994)}${HELD_SECRET_MASK}`, name: `${"n".repeat(94)}${HELD_SECRET_MASK}` });
    expect(shown.objects[0]).toMatchObject({ grain: `${"g".repeat(194)}${HELD_SECRET_MASK}` });
    expect(shown.objects[0]!.columns[1]!.description).toBe(`${"u".repeat(494)}${HELD_SECRET_MASK}`);
  });

  it("an object's grain cut to 200 and a metric's name cut to 100 are masked there as the catalog is read, and not when shorter", () => {
    const cut = catalogSetup({ definition: cutDefinition({ grain: `${"g".repeat(194)}${START}`, name: `${"n".repeat(94)}${START}` }) });
    const short = catalogSetup({ definition: cutDefinition({ grain: `${"g".repeat(193)}${START}`, name: `${"n".repeat(93)}${START}` }) });
    hold([SECRET]);
    const read = cut.platform.sql.approvedMappingSet(cut.draft.id)!.definition;
    expect(read.objects[0]!.grain).toBe(`${"g".repeat(194)}${HELD_SECRET_MASK}`);
    expect(read.metrics![0]!.name).toBe(`${"n".repeat(94)}${HELD_SECRET_MASK}`);
    const kept = short.platform.sql.approvedMappingSet(short.draft.id)!.definition;
    expect(kept.objects[0]!.grain).toBe(`${"g".repeat(193)}${START}`);
    expect(kept.metrics![0]!.name).toBe(`${"n".repeat(93)}${START}`);
    // The server's own saving back reads them as stored.
    const raw = cut.platform.sql.approvedMappingSet(cut.draft.id, { raw: true })!.definition;
    expect([raw.objects[0]!.grain, raw.metrics![0]!.name]).toEqual([`${"g".repeat(194)}${START}`, `${"n".repeat(94)}${START}`]);
  });

  it("a catalog value whose canonical text was cut to 200 at a held value's first part gets no vector, and one stored before is deleted", async () => {
    const values = [
      { id: "role_cut", object: STAFF, column: "UserRole", canonical: `${"c".repeat(194)}${START}`, aliases: [] },
      { id: "role_short", object: STAFF, column: "UserRole", canonical: `${"k".repeat(193)}${START}`, aliases: [] },
    ];
    const { platform, draft, build, local, milvus, sent } = catalogSetup({ definition: { values } });
    await build();
    const cut = catalogHash(`user role: ${values[0]!.canonical}`);
    const short = catalogHash(`user role: ${values[1]!.canonical}`);
    expect(local().has(cut) && milvus().has(cut) && local().has(short)).toBe(true);
    hold([SECRET]);
    await purge(platform, SECRET);
    expect(local().has(cut)).toBe(false);
    expect(milvus().has(cut)).toBe(false);
    expect(local().has(short) && milvus().has(short)).toBe(true);
    const before = sent.length;
    await build();
    expect(sent.slice(before).some((text) => text.includes("cccccc"))).toBe(false);
    expect(local().has(cut) || milvus().has(cut)).toBe(false);
    // The value itself is kept for SQL: only its vector is left out.
    expect(platform.sql.approvedMappingSet(draft.id)!.definition.values![0]!.canonical).toBe(values[0]!.canonical);
  });

  it("a catalog metric whose name was cut to 100 at a held value's first part: the vector stored before is deleted, and the entry is embedded masked", async () => {
    const name = `${"n".repeat(94)}${START}`;
    const { platform, build, local, milvus, sent } = catalogSetup({ definition: cutDefinition({ name }) });
    await build();
    const raw = catalogHash(`metric: ${name}. Every staff account (users)`);
    expect(local().has(raw) && milvus().has(raw)).toBe(true);
    hold([SECRET]);
    await purge(platform, SECRET);
    expect(local().has(raw)).toBe(false);
    expect(milvus().has(raw)).toBe(false);
    const before = sent.length;
    await build();
    expect(sent.slice(before).some((text) => text.includes(START))).toBe(false);
    expect(sent.slice(before)).toContain(`metric: ${"n".repeat(94)}${HELD_SECRET_MASK}. Every staff account (users)`);
  });
});

describe("cuts the third review found", () => {
  const plan = (mappingSetId: string) => ({ mappingSetId, metric: "staff", filters: [], time: { preset: "all_time" } }) as never;
  /** A question of real words, `size` characters long before `tail`. */
  const question = (lead: string, size: number, tail: string) => `${lead}${"word ".repeat(80)}`.slice(0, size) + tail;

  it("a glossary hit's title cut to 200 characters hides a held value's first part there, and not when shorter", async () => {
    const { platform, people, draft } = catalogSetup();
    const cut = question("how many staff accounts were created ", 194, `${SECRET} yesterday by the front desk team`);
    const whole = question("how many departments were opened ", 193, START);
    for (const asked of [cut, whole]) platform.semantic.index.recordExample({ question: asked, plan: plan(draft.id), status: "verified" }, people.admin);
    const titleOf = async (asked: string) => (await platform.semantic.resolve(asked, people.alice)).hits.find(({ kind }) => kind === "example")?.title;
    // Nothing held: as stored.
    expect(await titleOf("how many staff accounts were created")).toBe(cut.slice(0, 200));
    expect(await titleOf("how many departments were opened")).toBe(whole);
    hold([SECRET]);
    expect(await titleOf("how many staff accounts were created")).toBe(`${cut.slice(0, 194)}${HELD_SECRET_MASK}`);
    expect(await titleOf("how many departments were opened")).toBe(whole);
  });

  it("a verified example's question cut to 300 characters hides a held value's first part there, and not when shorter", () => {
    const { platform, people, draft } = catalogSetup();
    const cut = question("how many staff accounts were created ", 294, `${SECRET} yesterday`);
    const whole = question("how many departments were opened ", 293, START);
    const [one, two] = [cut, whole].map((asked) => platform.semantic.index.recordExample({ question: asked, plan: plan(draft.id), status: "verified" }, people.admin)!);
    const listed = () => Object.fromEntries(platform.semantic.index.examples({}).map((example) => [example.id, example.question]));
    expect(one!.question).toBe(cut.slice(0, 300));
    expect(listed()).toEqual({ [one!.id]: cut.slice(0, 300), [two!.id]: whole });
    hold([SECRET]);
    expect(listed()).toEqual({ [one!.id]: `${cut.slice(0, 294)}${HELD_SECRET_MASK}`, [two!.id]: whole });
    expect(platform.semantic.index.reviewExample(one!.id, "correct", people.admin, true).question).toBe(`${cut.slice(0, 294)}${HELD_SECRET_MASK}`);
    // Stored as it was cut.
    expect(unscoped(platform.db).get<{ question: string }>("SELECT question FROM semantic_examples WHERE id = ?", one!.id)!.question).toBe(cut.slice(0, 300));
  });

  it("a data-team question cut to 200 characters as a definition's evidence hides a held value's first part there, in the definition and its history", async () => {
    const { semantic, people } = glossarySetup();
    const evidence = [
      { kind: "clarification" as const, id: "clr_cut", note: `${"q".repeat(194)}${START}` },
      { kind: "clarification" as const, id: "clr_whole", note: `${"q".repeat(193)}${START}` },
      // Not a question cut to 200: kept whatever its length.
      { kind: "answer" as const, id: "ans_1", note: `${"a".repeat(194)}${START}` },
    ];
    const proposed = semantic.registry.propose("concept", { key: "door_code", name: "Door code", description: "The code of the door.", synonyms: [] }, people.admin, { evidence, submit: true });
    await semantic.decideDefinition(proposed.id, proposed.version, true, people.admin);
    const approvedNotes = () => semantic.registry.history(proposed.id).find(({ decision }) => decision === "approved")!.evidence.map(({ note }) => note);
    // Nothing held: as stored.
    expect(semantic.registry.get(proposed.id)!.evidence).toEqual(evidence);
    expect(approvedNotes()).toEqual(evidence.map(({ note }) => note));
    hold([SECRET]);
    const shown = [`${"q".repeat(194)}${HELD_SECRET_MASK}`, `${"q".repeat(193)}${START}`, `${"a".repeat(194)}${START}`];
    expect(semantic.registry.get(proposed.id)!.evidence.map(({ note }) => note)).toEqual(shown);
    expect(approvedNotes()).toEqual(shown);
  });

  it("an answer's detail cut to 300 characters hides a held value's first part there in the question history, and not when shorter", () => {
    const { platform, people } = platformFixture({ now: () => NOW });
    const insert = (id: string, detail: string, at: number) => platform.db.run(`INSERT INTO analytics_queries (id, workspace_id, bot_id, conversation_key, principal_id, question_hash, status, planner, detail, created_at)
      VALUES (?, ?, 'sql-bot', 'c', ?, 'h', 'clarify', 'ollama', ?, ?)`, id, people.alice.workspaceId, people.alice.id, detail, at);
    insert("aq_cut", `${"d".repeat(294)}${START}`, NOW);
    insert("aq_whole", `${"d".repeat(293)}${START}`, NOW - 1);
    const details = () => platform.analytics.history("sql-bot").map(({ detail }) => detail);
    expect(details()).toEqual([`${"d".repeat(294)}${START}`, `${"d".repeat(293)}${START}`]);
    hold([SECRET]);
    expect(details()).toEqual([`${"d".repeat(294)}${HELD_SECRET_MASK}`, `${"d".repeat(293)}${START}`]);
  });

  it("a finding's type cut to 60 characters hides a held value's first part there as the run's findings are read, and not when shorter", () => {
    const { platform, people } = platformFixture({ now: () => NOW });
    const ws = people.alice.workspaceId;
    platform.db.run(`INSERT INTO workflow_runs (id, workspace_id, orchestrator_bot_id, requested_by, principal_json, goal, pinned_json, status, created_at, updated_at)
      VALUES ('wr_1', ?, 'orchestrator', ?, ?, 'goal', '{}', 'completed', ?, ?)`, ws, people.alice.id, JSON.stringify(people.alice), NOW, NOW);
    const insert = (id: string, type: string, at: number) => platform.db.run(`INSERT INTO task_findings (id, workspace_id, run_id, step_id, producer_bot_id, finding_type, result_json, evidence_json, classification, consumers_json, created_at, expires_at)
      VALUES (?, ?, 'wr_1', 's', 'doc-bot', ?, '{}', '[]', 'internal', '["sql-bot"]', ?, ?)`, id, ws, type, at, NOW + 86_400_000);
    insert("tf_cut", `${"f".repeat(54)}${START}`, NOW);
    insert("tf_whole", `${"f".repeat(53)}${START}`, NOW + 1);
    const types = () => platform.engine.findings(people.alice, "sql-bot", "wr_1").map(({ type }) => type);
    expect(types()).toEqual([`${"f".repeat(54)}${START}`, `${"f".repeat(53)}${START}`]);
    hold([SECRET]);
    expect(types()).toEqual([`${"f".repeat(54)}${HELD_SECRET_MASK}`, `${"f".repeat(53)}${START}`]);
  });
});

describe("cuts the fourth review found", () => {
  it("a glossary entry whose stored text ends at a cut with a held value's first part gets no vector before the purge runs, and not when shorter", async () => {
    const { platform, semantic, people, approve, row, sent } = glossarySetup();
    const connector = platform.sql.saveConnector({ name: "Clinic", host: "sql.clinic.test", database: "Clinic", username: "reader", password: "x" }, people.admin);
    await platform.discovery.snapshot(connector.id, people.admin);
    // The interpreter's cuts, each trimmed after: a description at 1,000 and a missing source at 500.
    await approve({ key: "door_code", name: "Door code", description: `${"d".repeat(993)} ${START}`, synonyms: [] });
    await approve({ key: "gate_code", name: "Gate code", description: `${"g".repeat(992)} ${START}`, synonyms: [] });
    const missing = (conceptKey: string, text: string) => semantic.propose("mapping", { conceptKey, connectorId: connector.id, object: "dbo.vw_DeliveryDaily", role: "measure", missing: text }, people.admin, { submit: true });
    missing("door_code", `${"m".repeat(493)} ${START}`);
    missing("gate_code", `${"m".repeat(492)} ${START}`);
    await semantic.index.sync();
    const ending = () => sent.filter((text) => text.endsWith(START)).map((text) => text.slice(0, 4)).sort();
    // Nothing held: sent as stored.
    expect(ending()).toEqual(["door", "gate"]);
    sent.length = 0;
    await semantic.index.reindex(people.admin);
    expect(ending()).toEqual(["door", "gate"]);
    hold([SECRET]);
    sent.length = 0;
    // An administrator's reindex before the purge's first tick: an entry stored with the value's first part at a cut
    // waits, as the purge would delete its vector; a shorter one is sent as it is.
    await semantic.index.reindex(people.admin);
    expect(ending()).toEqual(["gate"]);
    for (const title of ["door code", "Door code"]) expect(row(title), title).toMatchObject({ embedding: null, vector_hash: null });
    for (const title of ["gate code", "Gate code"]) expect(row(title)!.embedding, title).not.toBeNull();
  });

  it("an alias suggestion's label cut to 200, or a metric's name cut to 100, hides a held value's first part there, and not when shorter", () => {
    const { platform, people, draft } = catalogSetup();
    const insert = (kind: string, ref: string, label: string) => platform.db.run(`INSERT INTO alias_suggestions (workspace_id, mapping_set_id, kind, ref, phrase, label, score, how, status, first_at, last_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, 'keyword', 'suggested', ?, ?)`, people.admin.workspaceId, draft.id, kind, ref, `phrase ${ref}`, label, NOW, NOW);
    const labels = { v1: `${"v".repeat(194)}${START}`, v2: `${"v".repeat(193)}${START}`, c1: `${"c".repeat(194)}${START}`, m1: `${"n".repeat(94)}${START}`, m2: `${"n".repeat(93)}${START}`, m3: `${"n".repeat(193)}${START}` };
    for (const [ref, label] of Object.entries(labels)) insert(ref.startsWith("v") ? "value" : ref.startsWith("c") ? "column" : "metric", ref, label);
    const shown = () => Object.fromEntries(platform.valueIndex.suggestions().map(({ ref, label }) => [ref, label]));
    expect(shown()).toEqual(labels);
    hold([SECRET]);
    expect(shown()).toEqual({ ...labels, v1: `${"v".repeat(194)}${HELD_SECRET_MASK}`, c1: `${"c".repeat(194)}${HELD_SECRET_MASK}`, m1: `${"n".repeat(94)}${HELD_SECRET_MASK}` });
  });
});

describe("cuts the fifth review found", () => {
  /** A document added to the glossary, an index pass over all of it, and which of its entries have a vector. */
  function documents() {
    const setup = glossarySetup();
    const { semantic, people, vectors, platform } = setup;
    return {
      ...setup,
      add: (source: string, title: string, text: string, version = "1") => semantic.addDocument({ title, text, source, version }, people.admin).id,
      index: () => semantic.index.sync({ force: true, limit: 1000 }),
      vectored: (...entries: string[]) => {
        const milvus = new Set(vectors.rows(MODEL_COLLECTION).map(({ entry }) => entry));
        return entries.map((entry) => {
          const here = unscoped(platform.db).get<{ vector_hash: string | null; embedding: Uint8Array | null }>("SELECT vector_hash, embedding FROM semantic_index WHERE doc_id = ?", entry)!;
          expect(Boolean(here.vector_hash && here.embedding), entry).toBe(milvus.has(entry));
          return milvus.has(entry);
        });
      },
    };
  }

  it("a glossary document passage ending with a held value's first part gets no vector, and the one stored before is deleted, as in the Knowledge Base", async () => {
    const { platform, semantic, people, sent, add, index, vectored } = documents();
    // 499 passages of 500 characters, then one cut at 800 inside the value: the 500th passage kept, its rest not stored.
    const long = add("long.md", "Gate manual", [...Array<string>(499).fill("a".repeat(500)), `${"z".repeat(800 - START.length)}${SECRET} gate`].join("\n\n"));
    const short = add("short.md", "Gate note", `The gate code starts ${SECRET.slice(0, 5)}`);
    const entries = [`doc:${long}:499`, `doc:${long}:0`, `doc:${short}:0`];
    const ending = () => sent.filter((text) => text.endsWith(START)).length;
    await index();
    // Nothing held: sent and stored as before.
    expect(vectored(...entries)).toEqual([true, true, true]);
    expect(ending()).toBe(1);
    hold([SECRET]);
    await purge(platform, SECRET);
    expect(vectored(...entries)).toEqual([false, true, true]);
    sent.length = 0;
    await semantic.index.reindex(people.admin);
    await index();
    expect(ending()).toBe(0);
    expect(vectored(...entries)).toEqual([false, true, true]);
  });

  it("a glossary document's title cut at 200 inside its version, alone or with the cut at 120, hides a held value's first part there, and its passage gets no vector; not when shorter", async () => {
    const { platform, semantic, people, sent, add, index, vectored } = documents();
    const text = "Latches go up at the gate.";
    // The title, " (" and the version are cut to 200: 8 characters of the value are left, 8 after both cuts, and 5.
    const version = add("version.md", "t".repeat(119), text, `${"v".repeat(71)}${SECRET}`);
    const both = add("both.md", `${"T".repeat(114)}${SECRET} manual`, text, `${"w".repeat(70)}${SECRET}`);
    const shorter = add("shorter.md", "u".repeat(120), text, `${"x".repeat(73)}${SECRET.slice(0, 7)}`);
    const entries = [version, both, shorter].map((id) => `doc:${id}:0`);
    const titles = async () => (await semantic.resolve("latches gate", people.admin)).hits.map(({ title }) => title).sort();
    const stored = [`${"T".repeat(114)}${START} (${"w".repeat(70)}Zq7wXpas`, `${"t".repeat(119)} (${"v".repeat(71)}Zq7wXpas`, `${"u".repeat(120)} (${"x".repeat(73)}Zq7wX`];
    const withStart = () => sent.filter((one) => one.includes(START)).map((one) => one[0]).sort();
    await index();
    // Nothing held: shown, sent and stored as before.
    expect(await titles()).toEqual(stored);
    expect(vectored(...entries)).toEqual([true, true, true]);
    expect(withStart()).toEqual(["T", "t"]);
    hold([SECRET]);
    expect(await titles()).toEqual([`${"T".repeat(114)}${HELD_SECRET_MASK} (${"w".repeat(70)}${HELD_SECRET_MASK}`, `${"t".repeat(119)} (${"v".repeat(71)}${HELD_SECRET_MASK}`, stored[2]]);
    await purge(platform, SECRET);
    expect(vectored(...entries)).toEqual([false, false, true]);
    sent.length = 0;
    await semantic.index.reindex(people.admin);
    expect(withStart()).toEqual([]);
    expect(vectored(...entries)).toEqual([false, false, true]);
  });

  it("a document's version cut to 40 characters in its audit row hides a held value's first part there as the audit is read, and not when shorter; the row stays as written", () => {
    const { platform, add } = documents();
    const cut = `${"w".repeat(34)}${SECRET} draft`;
    const shorter = `${"w".repeat(33)}${START}`;
    add("cut.md", "Doors", "Latches go up.", cut);
    add("shorter.md", "Doors", "Latches go up.", shorter);
    const read = () => platform.audit.list({ action: "semantic.document" }).map(({ detail }) => detail);
    const written = () => unscoped(platform.db).all<{ detail_json: string }>("SELECT detail_json FROM audit_events WHERE action = 'semantic.document' ORDER BY id").map(({ detail_json }) => detail_json);
    const before = written();
    const asWritten = [{ chunks: 1, version: shorter }, { chunks: 1, version: cut.slice(0, 40) }];
    // Nothing held: read as written.
    expect(read()).toEqual(asWritten);
    hold([SECRET]);
    expect(read()).toEqual([asWritten[0], { chunks: 1, version: `${"w".repeat(34)}${HELD_SECRET_MASK}` }]);
    expect(written()).toEqual(before);
  });

  it("a glossary document passage stored with a held value in another layout, or with one a cut runs into it from a neighbour, loses its vector, as the index pass reads it (CONTINUE C1)", async () => {
    const { platform, add, index, vectored } = documents();
    const LAYOUT = "Kestrel  Harbour 8812";
    // `addDocument` collapses whitespace: the stored passage writes the value with one space, the Vault with two.
    const spaced = add("spaced.md", "Gate note", "The gate code is Kestrel\tHarbour 8812 today.");
    // Cut at 800 four characters into SECRET: no passage ends with its first six, the next begins with its rest.
    const across = add("across.md", "Gate manual", `${"z".repeat(796)}${SECRET} gate`);
    const near = add("near.md", "Gate list", "The gate code is Kestrel Harbour 8813 today.");
    const entries = [`doc:${spaced}:0`, `doc:${across}:0`, `doc:${across}:1`, `doc:${near}:0`];
    await index();
    expect(vectored(...entries)).toEqual([true, true, true, true]);
    hold([LAYOUT, SECRET]);
    await purge(platform, LAYOUT, SECRET);
    expect(vectored(...entries)).toEqual([false, false, false, true]);
    await index();
    expect(vectored(...entries)).toEqual([false, false, false, true]);
  });

  it("a glossary document whose title holds a held value in another layout loses its vector, and the index pass embeds none: the title is embedded with the passage", async () => {
    const { platform, sent, add, index, vectored } = documents();
    const LAYOUT = "Kestrel  Harbour 8812";
    const titled = add("titled.md", "Kestrel\tHarbour 8812 manual", "Visitors sign in at the desk.");
    const near = add("near.md", "Kestrel\tHarbour 8813 manual", "Visitors sign in at the desk.");
    const entries = [`doc:${titled}:0`, `doc:${near}:0`];
    await index();
    expect(vectored(...entries)).toEqual([true, true]);
    hold([LAYOUT]);
    await purge(platform, LAYOUT);
    expect(vectored(...entries)).toEqual([false, true]);
    sent.length = 0;
    await index();
    expect(vectored(...entries)).toEqual([false, true]);
    expect(sent.join("\n")).not.toContain("8812");
  });
});
