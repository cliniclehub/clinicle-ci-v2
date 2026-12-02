// The catalog search index and the planner that uses it. The embedding model is a fake that places a text by the idea it
// contains, so each test states exactly which words are close to which values; the opt-in suite beside this one
// (value-index.integration.test.ts) measures the real model.
import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import type { SqlMappingDefinition } from "../../../shared/agent-platform.ts";
import type { IncomingMessage, ServerResponse } from "node:http";

import { createAgentPlatformRoutes } from "../../routes/agent-platform.ts";
import type { RequestAuth } from "../../request-auth.ts";
import { openPlatformDb } from "../db.ts";
import { platformFixture, unscoped } from "../platform.testkit.ts";
import type { Catalog } from "./resolver.ts";
import { phrasesOf, planWithSimilarity } from "./similarity.ts";
import { catalogDocs, spellingRelative } from "./value-index.ts";

const NOW = Date.UTC(2026, 10, 17, 6, 0, 0);
const STAFF = "dbo.vw_Staff";
const PAYROLL = "dbo.vw_Payroll";

const definition: SqlMappingDefinition = {
  domain: "Clinic",
  objects: [
    { name: STAFF, description: "One row per staff account", columns: [
      { name: "StaffKey", description: "", role: "identifier" }, { name: "UserRole", description: "What the account may do", role: "dimension" },
      { name: "Department", description: "", role: "dimension" }, { name: "Attendance", description: "", role: "dimension" },
    ] },
    { name: PAYROLL, description: "Pay bands", columns: [{ name: "Band", description: "", role: "dimension" }] },
  ],
  entities: [], relationships: [], definitions: [], statusMappings: [], templates: [],
  metrics: [
    { id: "staff", name: "Staff", description: "Every staff account", object: STAFF, aggregation: "count", synonyms: ["users", "accounts"] },
    { id: "bands", name: "Pay bands", description: "Bands that set earnings", object: PAYROLL, aggregation: "count" },
  ],
  values: [
    { id: "role_administrator", object: STAFF, column: "UserRole", canonical: "Administrator", aliases: [] },
    { id: "role_nurse", object: STAFF, column: "UserRole", canonical: "Nurse", aliases: [] },
    { id: "dept_pediatrics", object: STAFF, column: "Department", canonical: "Pediatrics", aliases: [] },
    { id: "dept_cardiology", object: STAFF, column: "Department", canonical: "Cardiology", aliases: [] },
    { id: "att_no_show", object: STAFF, column: "Attendance", canonical: "no_show", aliases: [] },
    { id: "att_cancelled", object: STAFF, column: "Attendance", canonical: "cancelled", aliases: [] },
    { id: "band_executive", object: PAYROLL, column: "Band", canonical: "Executive", aliases: [] },
  ],
};

/** Ideas, and the words that carry each. A text sits on the axis of every idea it mentions; two texts sharing an idea are
 * close, and a text with none is far from everything. */
const IDEAS = [["admin"], ["nurse"], ["kids", "pediatric"], ["heart", "cardio"], ["missed", "no show", "cancel"], ["boss", "executive"]];
/** A small direction of the text's own, so two texts that share no idea are not close to each other either. */
const own = (text: string) => { const hash = createHash("sha256").update(text).digest(); return Array.from({ length: 24 }, (_, at) => (hash[at]! / 255 - 0.5) * 0.12); };
const vectorOf = (text: string) => [...IDEAS.map((ideas) => ideas.some((idea) => text.toLowerCase().includes(idea)) ? 1 : 0), ...own(text)];

function fakeEmbeddings() {
  const calls: Array<{ model: string; input: string[] }> = [];
  const state = { down: false };
  const send: typeof fetch = async (url, init) => {
    if (!String(url).endsWith("/api/embed")) throw new Error(`unexpected request to ${String(url)}`);
    if (state.down) throw new Error("connect ECONNREFUSED 127.0.0.1:11434");
    const body = JSON.parse(String(init?.body)) as { model: string; input: string[] };
    calls.push(body);
    return new Response(JSON.stringify({ embeddings: body.input.map(vectorOf) }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { calls, state, send, embedded: () => calls.flatMap(({ input }) => input) };
}

function setup(options: { embeddings?: boolean; database?: string; workspaceId?: string; allowed?: string[]; clock?: { now: number }; botId?: string } = {}) {
  const botId = options.botId ?? "staff-bot";
  const model = fakeEmbeddings();
  const clock = options.clock ?? { now: NOW };
  const fixture = platformFixture({
    now: () => clock.now, fetch: model.send, answer: () => ({ columns: ["value"], rows: [[4]], truncated: false }),
    ...(options.database ? { database: options.database } : {}), ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
  });
  const { platform, people } = fixture;
  const connector = platform.sql.saveConnector({ name: "Clinic", host: "sql.clinic.test", database: "Clinic", username: "reader", password: "x" }, people.admin);
  const draft = platform.sql.saveMappingSet({ connectorId: connector.id, name: "Staff", definition, audience: { everyone: true, teams: [], people: [] } }, people.admin);
  platform.sql.approveMappingSet(draft.id, people.admin);
  if (options.embeddings !== false) platform.analyticsSettings.save({ ollamaUrl: "http://127.0.0.1:11434", model: "", planner: "deterministic", timeoutMs: 10_000, embeddingModel: "qwen3-embedding:0.6b" }, people.admin);
  fixture.publish(botId, (config) => {
    config.access.everyone = true;
    Object.assign(config.capabilities.sqlExecution, { enabled: true, connectorId: connector.id, mappingSetIds: [draft.id], allowedObjects: options.allowed ?? [STAFF] });
    config.capabilities.sqlKnowledge.enabled = false;
  }, "analytics");
  const ask = (question: string, conversationKey = "c1") => platform.analytics.ask({
    principal: people.alice, botId, grants: platform.authorizer.grantsFor(people.alice, botId)!, question, conversationKey,
  });
  return { fixture, platform, people, model, mappingSetId: draft.id, ask, clock };
}

describe("reading a word as the approved value it is a spelling relative of", () => {
  it("answers for admin with the stored value Administrator, says how it read the word, and filters by the canonical value", async () => {
    const { ask, fixture, model } = setup();
    const answer = await ask("How many admin users?");
    expect(answer).toMatchObject({ status: "answered", value: 4, plan: { metric: "staff", filters: [{ valueId: "role_administrator" }] },
      interpreted: [{ said: "admin", as: "Administrator", column: "UserRole" }] });
    expect(answer.text).toBe("Staff: 4, where UserRole is Administrator. Read \"admin\" as Administrator (UserRole).");
    expect(answer.ignored).toBeUndefined();
    const call = fixture.driver.calls.at(-1)!;
    expect(call.sql).toContain("t.[UserRole] = @p0");
    expect(call.parameters).toMatchObject({ p0: "Administrator" });
    // The question itself is never embedded: only the word nothing else explained, behind the model's instruction.
    expect(model.embedded().some((text) => text.includes("How many"))).toBe(false);
    expect(model.embedded().at(-1)).toMatch(/Query: admin$/u);
  });

  it("leaves the answer as it was when no embedding model is chosen: the word is reported as unused, and nothing is called", async () => {
    const { ask, model } = setup({ embeddings: false });
    const answer = await ask("How many admin users?");
    expect(answer).toMatchObject({ status: "answered", plan: { metric: "staff", filters: [] }, ignored: ["admin"] });
    expect(answer.interpreted).toBeUndefined();
    expect(model.calls).toEqual([]);
  });

  it("resolves the plural the same way, and an approved alias needs no lookup at all", async () => {
    const { ask, platform, people, mappingSetId, model } = setup();
    expect(await ask("How many admins?")).toMatchObject({ status: "answered", plan: { filters: [{ valueId: "role_administrator" }] }, interpreted: [{ said: "admins", as: "Administrator" }] });
    expect(platform.valueIndex.suggestions()).toEqual([expect.objectContaining({ mappingSetId, kind: "value", ref: "role_administrator", phrase: "admins", label: "Administrator", how: "read", status: "suggested" })]);
    // An administrator approves the word: it goes into a draft of the catalog, and resolves for everyone once that draft is approved.
    const decided = platform.valueIndex.decideSuggestion({ mappingSetId, kind: "value", ref: "role_administrator", phrase: "admins" }, true, people.admin);
    expect(decided).toEqual({ status: "approved", draftVersion: 2 });
    expect(platform.sql.mappingSet(mappingSetId)).toMatchObject({ status: "draft", version: 2 });
    expect(platform.sql.approvedMappingSet(mappingSetId)!.definition.values!.find(({ id }) => id === "role_administrator")!.aliases).toEqual([]);
    platform.sql.approveMappingSet(mappingSetId, people.admin);
    const before = model.calls.length;
    const answer = await ask("How many admins?", "c2");
    expect(answer).toMatchObject({ status: "answered", plan: { filters: [{ valueId: "role_administrator" }] } });
    expect(answer.interpreted).toBeUndefined();
    expect(model.calls.length).toBe(before);
    expect(platform.valueIndex.suggestions()).toEqual([]);
  });
});

describe("asking instead of assuming", () => {
  it("offers a value that is close in meaning but not in spelling as a choice, never as the answer", async () => {
    const { ask, fixture, platform } = setup();
    const answer = await ask("How many kids staff?");
    expect(answer).toMatchObject({ status: "clarify", clarify: { question: "The approved data does not define \"kids\". Did you mean one of these?", options: ["Pediatrics"] } });
    expect(fixture.driver.calls).toEqual([]);
    expect(platform.valueIndex.suggestions()).toEqual([expect.objectContaining({ ref: "dept_pediatrics", phrase: "kids", how: "offered" })]);
    // The person picks; the panel asks again with the choice in the question, which the catalog resolves by name.
    expect(await ask("How many kids staff? (Pediatrics)")).toMatchObject({ status: "answered", plan: { filters: [{ valueId: "dept_pediatrics" }] } });
  });

  it("offers every value a word is equally close to", async () => {
    const { ask } = setup();
    const answer = await ask("How many staff missed?");
    expect(answer.status).toBe("clarify");
    expect(answer.clarify!.options.sort()).toEqual(["cancelled", "no_show"]);
  });

  it("does nothing for a word that is close to nothing", async () => {
    const { ask, platform } = setup();
    expect(await ask("How many banana staff?")).toMatchObject({ status: "answered", plan: { filters: [] }, ignored: ["banana"] });
    expect(platform.valueIndex.suggestions()).toEqual([]);
  });

  it("never keeps a long number as a suggested word", async () => {
    const { platform, mappingSetId } = setup();
    const doc = catalogDocs({ mappingSetId, version: 1, name: "Staff", definition }).find(({ ref }) => ref === "role_administrator")!;
    platform.valueIndex.suggest({ doc, phrase: "admin 0791234567", score: 0.9, how: "read" });
    expect(platform.valueIndex.suggestions()).toEqual([]);
  });
});

describe("authorization comes before retrieval", () => {
  it("never embeds, scores or offers an entry of a view the bot is not granted", async () => {
    const { ask, model, platform, people } = setup({ allowed: [STAFF] });
    // "boss" is close to the pay band Executive, which lives in a view this bot may not query.
    const answer = await ask("How many boss staff?");
    expect(answer).toMatchObject({ status: "answered", ignored: ["boss"] });
    expect(model.embedded().some((text) => /Executive|band/iu.test(text))).toBe(false);
    const granted = platform.analytics.catalogsFor(platform.authorizer.grantsFor(people.alice, "staff-bot")!);
    const found = await platform.valueIndex.search(["boss"], granted);
    expect(found.matches[0]!.hits.map(({ doc }) => doc.label)).not.toContain("Executive");
  });

  it("offers the same entry once the bot is granted its view", async () => {
    const { ask } = setup({ allowed: [STAFF, PAYROLL] });
    expect(await ask("How many boss bands?")).toMatchObject({ status: "clarify", clarify: { options: ["Executive"] } });
  });

  it("keeps one workspace's vectors from another in the same database file", async () => {
    const file = `${platformFixture().dataDir}/shared.db`;
    const first = setup({ database: file, workspaceId: "ws_first", botId: "first-bot" });
    await first.ask("How many admin users?");
    const docs = catalogDocs({ mappingSetId: first.mappingSetId, version: 1, name: "Staff", definition }).filter(({ object }) => object === STAFF).length;
    expect(first.platform.valueIndex.status(first.mappingSetId)).toMatchObject({ model: "qwen3-embedding:0.6b", indexed: docs });
    const second = setup({ database: file, workspaceId: "ws_second", botId: "second-bot" });
    expect(second.platform.valueIndex.status(second.mappingSetId)).toMatchObject({ indexed: 0 });
    await second.ask("How many admin users?");
    // The second workspace embedded its own entries: it read nothing the first had stored.
    expect(second.model.embedded().filter((text) => text === "user role: Administrator")).toHaveLength(1);
    const raw = openPlatformDb(file, { workspaceId: "ws_first" });
    expect(unscoped(raw).all<{ workspace_id: string; n: number }>("SELECT workspace_id, COUNT(*) AS n FROM catalog_vectors GROUP BY workspace_id ORDER BY workspace_id")).toEqual([
      { workspace_id: "ws_first", n: docs }, { workspace_id: "ws_second", n: docs },
    ]);
    raw.close();
  });
});

describe("the index itself", () => {
  it("embeds each entry once, and after a new catalog version only what changed", async () => {
    const { ask, model, platform, people, mappingSetId } = setup();
    await ask("How many admin users?");
    const first = model.embedded().filter((text) => !text.startsWith("Instruct:"));
    expect(first).toContain("user role: Administrator");
    expect(new Set(first).size).toBe(first.length);
    await ask("How many admin users?", "c2");
    expect(model.embedded().filter((text) => !text.startsWith("Instruct:"))).toEqual(first);
    // A question embeds only the entries its bot is granted; building the catalog's index embeds the rest, once.
    expect(await platform.valueIndex.build(mappingSetId, people.admin)).toMatchObject({ entries: 13, embedded: 3 });
    const built = model.embedded().filter((text) => !text.startsWith("Instruct:")).length;
    const next = { ...definition, values: [...definition.values!, { id: "role_pharmacist", object: STAFF, column: "UserRole", canonical: "Pharmacist", aliases: [] }] };
    platform.sql.saveMappingSet({ connectorId: platform.sql.mappingSet(mappingSetId)!.connectorId, name: "Staff", definition: next, audience: { everyone: true, teams: [], people: [] } }, people.admin, mappingSetId);
    platform.sql.approveMappingSet(mappingSetId, people.admin);
    expect(await platform.valueIndex.build(mappingSetId, people.admin)).toMatchObject({ embedded: 1 });
    expect(model.embedded().filter((text) => !text.startsWith("Instruct:")).slice(built)).toEqual(["user role: Pharmacist"]);
    expect(platform.audit.list({ action: "catalog.index" })[0]).toMatchObject({ outcome: "allowed", detail: { version: 2, embedded: 1 } });
  });

  it("answers as before when the embedding model is down, says so once in the audit log, and does not call it again for a while", async () => {
    const clock = { now: NOW };
    const { ask, model, platform } = setup({ clock });
    model.state.down = true;
    expect(await ask("How many admin users?")).toMatchObject({ status: "answered", plan: { filters: [] }, ignored: ["admin"] });
    expect(await ask("How many admin users?", "c2")).toMatchObject({ status: "answered", ignored: ["admin"] });
    expect(platform.audit.list({ action: "catalog.search" })).toHaveLength(1);
    expect(platform.audit.list({ action: "catalog.search" })[0]).toMatchObject({ outcome: "error", detail: { error: expect.stringContaining("ECONNREFUSED") } });
    expect(platform.valueIndex.status()).toMatchObject({ available: false, problem: expect.stringContaining("ECONNREFUSED") });
    model.state.down = false;
    clock.now += 31_000;
    expect(await ask("How many admin users?", "c3")).toMatchObject({ status: "answered", plan: { filters: [{ valueId: "role_administrator" }] } });
  });

  it("drops vectors no approved catalog uses", async () => {
    const { ask, platform, people, mappingSetId, fixture } = setup();
    await ask("How many admin users?");
    const without = { ...definition, values: definition.values!.filter(({ id }) => id !== "role_nurse") };
    platform.sql.saveMappingSet({ connectorId: platform.sql.mappingSet(mappingSetId)!.connectorId, name: "Staff", definition: without, audience: { everyone: true, teams: [], people: [] } }, people.admin, mappingSetId);
    platform.sql.approveMappingSet(mappingSetId, people.admin);
    // Building the new version's index drops what only the old version used, here and in the vector database.
    expect(await platform.valueIndex.build(mappingSetId, people.admin)).toMatchObject({ pruned: 1 });
    const { entries, indexed } = platform.valueIndex.status(mappingSetId);
    expect(indexed).toBe(entries);
    expect(fixture.memoryVectors!.rows()).toHaveLength(entries!);
    expect(await platform.valueIndex.prune()).toBe(0);
  });

  it("finds an entry by a word of its description when there would otherwise be no answer, with no embedding model at all", async () => {
    const { ask, model } = setup({ embeddings: false, allowed: [STAFF, PAYROLL] });
    expect(await ask("What are our earnings?")).toMatchObject({ status: "clarify", clarify: { options: ["Pay bands"] } });
    expect(model.calls).toEqual([]);
  });

  it("refuses a suggestion decision for a word nobody suggested, and dismissing keeps the catalog as it is", async () => {
    const { ask, platform, people, mappingSetId } = setup();
    expect(() => platform.valueIndex.decideSuggestion({ mappingSetId, kind: "value", ref: "role_administrator", phrase: "root" }, true, people.admin)).toThrow(/No such suggestion/u);
    await ask("How many admin users?");
    expect(platform.valueIndex.decideSuggestion({ mappingSetId, kind: "value", ref: "role_administrator", phrase: "admin" }, false, people.admin)).toEqual({ status: "dismissed" });
    expect(platform.sql.mappingSet(mappingSetId)).toMatchObject({ status: "approved", version: 1 });
    expect(platform.valueIndex.suggestions("dismissed")).toHaveLength(1);
  });
});

describe("the pieces", () => {
  it("tells a spelling relative from a word that is only close in meaning", () => {
    expect(spellingRelative("admin", ["Administrator"])).toBe(true);
    expect(spellingRelative("admins", ["Administrator"])).toBe(true);
    expect(spellingRelative("cardio", ["Cardiology"])).toBe(true);
    expect(spellingRelative("kids", ["Pediatrics"])).toBe(false);
    expect(spellingRelative("ad", ["Administrator"])).toBe(false);
    expect(spellingRelative("video call", ["telehealth"])).toBe(false);
  });

  it("keeps neighbouring unexplained words together as one phrase", () => {
    expect(phrasesOf("How many video call visits in Zarqa last week?", ["video", "call", "zarqa"])).toEqual(["video call", "zarqa"]);
  });

  it("indexes values, metrics and the columns a question can group by, and no identifier or free-text column", () => {
    const docs = catalogDocs({ mappingSetId: "ms", version: 1, name: "Staff", definition });
    expect(docs.filter(({ kind }) => kind === "value")).toHaveLength(7);
    expect(docs.find(({ ref }) => ref === "role_administrator")).toMatchObject({ text: "user role: Administrator", label: "Administrator", column: "UserRole" });
    expect(docs.find(({ kind, label }) => kind === "column" && label === "UserRole")).toMatchObject({ text: "column: user role. What the account may do" });
    expect(docs.some(({ label }) => label === "StaffKey")).toBe(false);
  });

  it("uses a match only to choose among approved values: the plan still names catalog ids and nothing else", async () => {
    const catalog: Catalog = { mappingSetId: "ms", version: 1, name: "Staff", definition };
    const doc = catalogDocs(catalog).find(({ ref }) => ref === "role_administrator")!;
    const outcome = await planWithSimilarity({
      question: "How many admin users?", catalogs: [catalog], previous: null, now: NOW, mode: "deterministic", model: null,
      index: { search: async () => ({ model: "qwen3-embedding:0.6b", vectors: "used", matches: [{ phrase: "admin", margin: 0.3, hits: [{ doc, vector: 0.9, keyword: 0, fused: 1 }] }] }), suggest: () => undefined },
    });
    expect(outcome).toMatchObject({ status: "planned", plan: { mappingSetId: "ms", metric: "staff", filters: [{ valueId: "role_administrator" }] }, interpreted: [{ said: "admin", as: "Administrator" }] });
  });
});

describe("the routes", () => {
  const session = (scopes: Array<"admin" | "client">, email: string): RequestAuth => ({
    kind: "session", via: "cookie", scopes,
    session: { id: `s-${email}`, tokenHash: "x".repeat(64), label: email, scopes, createdAt: 0, lastSeenAt: 0, expiresAt: Date.now() + 60_000, email },
  });

  it("let an administrator build the index and decide suggestions, and refuse everyone else", async () => {
    const { fixture, platform, ask, mappingSetId, model } = setup();
    const routes = createAgentPlatformRoutes({
      platform, bots: () => [...fixture.bots.values()], people: () => [], libraries: () => [], currentAudience: () => ({ everyone: true, people: [] }),
      principalOf: (auth) => auth.kind === "session"
        ? { workspaceId: fixture.workspaceId, kind: "person", id: `p_${auth.session.email}`, email: auth.session.email ?? null, admin: auth.scopes.includes("admin") } : fixture.people.owner,
    });
    const request = async (auth: RequestAuth, method: string, path: string, body?: unknown) => {
      let status = 0;
      let answer: unknown;
      await routes({
        req: {} as IncomingMessage, res: { setHeader() {} } as unknown as ServerResponse, url: new URL(`http://127.0.0.1${path}`), path, method, auth,
        json: ((_res: ServerResponse, code: number, value: unknown) => { status = code; answer = value; }) as never, readBody: (async () => body) as never,
      });
      return { status, answer: answer as Record<string, unknown> };
    };
    const admin = session(["client", "admin"], "admin@clinic.test");
    const reader = session(["client"], "alice@clinic.test");
    const base = "/api/agent-platform";
    expect(await request(admin, "POST", `${base}/sql/mapping-sets/${mappingSetId}/index`)).toMatchObject({ status: 200, answer: { entries: 13, embedded: 13, model: "qwen3-embedding:0.6b" } });
    expect(await request(admin, "GET", `${base}/sql/mapping-sets/${mappingSetId}/index`)).toMatchObject({ status: 200, answer: { entries: 13, indexed: 13, available: true } });
    await ask("How many admin users?");
    const listed = await request(admin, "GET", `${base}/analytics/alias-suggestions`);
    expect(listed.answer.suggestions).toEqual([expect.objectContaining({ phrase: "admin", label: "Administrator", ref: "role_administrator" })]);
    const body = { mappingSetId, kind: "value", ref: "role_administrator", phrase: "admin" };
    for (const [method, path] of [["GET", `${base}/analytics/alias-suggestions`], ["POST", `${base}/analytics/alias-suggestions/approve`], ["POST", `${base}/sql/mapping-sets/${mappingSetId}/index`]] as const) {
      expect((await request(reader, method, path, body)).status).toBe(403);
    }
    expect(await request(admin, "POST", `${base}/analytics/alias-suggestions/approve`, body)).toMatchObject({ status: 200, answer: { status: "approved", draftVersion: 2 } });
    expect((await request(admin, "POST", `${base}/analytics/alias-suggestions/approve`, { ...body, extra: true })).status).toBe(400);
    expect(model.calls.length).toBeGreaterThan(0);
  });
});
