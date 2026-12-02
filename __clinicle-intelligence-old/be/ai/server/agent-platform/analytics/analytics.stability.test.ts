// Regression tests for the failures found by running the metadata skill on real views: a model context that was never
// sized (a 40-column view came back with 21 columns described and no error), replies that failed whole for one synonym
// too many, a profile that failed with an unexplained HTTP 500 and left half its columns written, and structure changes
// the fingerprint could not see.
import { describe, expect, it } from "vitest";

import type { DiscoveredObject } from "../../../shared/agent-platform.ts";
import { platformFixture } from "../platform.testkit.ts";
import { PlatformError } from "../principal.ts";
import type { SqlDriver, SqlQueryResult } from "../sql-connectors.ts";
import { columnSignature, diffSnapshots, fingerprint, objectFingerprint } from "./discovery.ts";
import { COLUMN_BATCH, METADATA_PROMPT_VERSION } from "./metadata-agent.ts";
import { DEFAULT_CONTEXT_TOKENS, ModelError, ollamaJsonModel, type JsonModel } from "./ollama.ts";
import { strategyFor } from "./profiling.ts";

const settings = { ollamaUrl: "http://127.0.0.1:11434", model: "qwen2.5:7b-instruct", timeoutMs: 5_000 };
const call = { system: "Describe.", user: "{}", format: { type: "object" }, parse: (value: unknown) => value as { ok: boolean } };
const reply = (content: string, extra: Record<string, unknown> = {}) => new Response(JSON.stringify({ model: "qwen2.5:7b-instruct", message: { content }, done_reason: "stop", prompt_eval_count: 120, eval_count: 40, ...extra }), { status: 200 });

describe("the model client", () => {
  it("sizes the context and the reply on every call, and reports what the call cost", async () => {
    const bodies: Array<{ options: Record<string, number>; model: string }> = [];
    const send = (async (_url: string | URL | Request, init?: RequestInit) => { bodies.push(JSON.parse(String(init!.body))); return reply("{\"ok\":true}"); }) as typeof fetch;
    const answer = await ollamaJsonModel({ ...settings, models: { planning: "small:1b" } }, send)({ ...call, maxOutputTokens: 600 });
    expect(bodies[0]!.options).toEqual({ temperature: 0, num_ctx: DEFAULT_CONTEXT_TOKENS, num_predict: 600 });
    expect(answer).toMatchObject({ value: { ok: true }, attempts: 1, usage: { promptTokens: 120, outputTokens: 40, calls: 1 } });
    // A task with its own model uses it; the others use the default.
    await ollamaJsonModel({ ...settings, contextTokens: 4_096, models: { planning: "small:1b" } }, send)({ ...call, task: "planning" });
    expect(bodies[1]).toMatchObject({ model: "small:1b", options: { num_ctx: 4_096 } });
    expect(bodies[0]!.model).toBe("qwen2.5:7b-instruct");
  });

  it("refuses a prompt that cannot fit before sending it, and treats a cut reply as an error rather than an answer", async () => {
    let sent = 0;
    const send = (async () => { sent++; return reply("{\"ok\":true}"); }) as typeof fetch;
    const tooLong = ollamaJsonModel({ ...settings, contextTokens: 2_048 }, send)({ ...call, user: "x".repeat(9_000) });
    await expect(tooLong).rejects.toMatchObject({ category: "context_overflow", status: 422 });
    expect(sent).toBe(0);
    // The reply stopped at the token limit: half an answer. Asking again with the same prompt cannot help, so it is not asked.
    const cut = (async () => { sent++; return reply("{\"ok\":", { done_reason: "length" }); }) as typeof fetch;
    await expect(ollamaJsonModel(settings, cut)(call)).rejects.toMatchObject({ category: "truncated" });
    expect(sent).toBe(1);
    // The prompt filled the window, so the model did not read all of it, whatever it answered.
    const full = (async () => reply("{\"ok\":true}", { prompt_eval_count: DEFAULT_CONTEXT_TOKENS })) as typeof fetch;
    await expect(ollamaJsonModel(settings, full)(call)).rejects.toMatchObject({ category: "context_overflow" });
  });

  it("asks once more for a reply that does not validate, showing the model what it said, and names every other failure", async () => {
    const bodies: Array<{ messages: Array<{ role: string; content: string }> }> = [];
    const parse = (value: unknown) => { if (!(value as { ok?: boolean }).ok) throw new Error("ok must be true"); return value as { ok: boolean }; };
    const second = (async (_url: string | URL | Request, init?: RequestInit) => { bodies.push(JSON.parse(String(init!.body))); return reply(bodies.length === 1 ? "{\"ok\":false}" : "{\"ok\":true}"); }) as typeof fetch;
    expect(await ollamaJsonModel(settings, second)({ ...call, parse })).toMatchObject({ attempts: 2, usage: { calls: 2, promptTokens: 240 } });
    expect(bodies[1]!.messages.slice(2)).toEqual([{ role: "assistant", content: "{\"ok\":false}" }, { role: "user", content: "Your previous reply was rejected: ok must be true. Reply again with JSON that matches the schema." }]);

    const never = (async () => reply("not json at all")) as typeof fetch;
    await expect(ollamaJsonModel(settings, never)(call)).rejects.toMatchObject({ category: "invalid_output", status: 502 });
    const html = (async () => new Response("<html>Bad gateway</html>", { status: 200 })) as typeof fetch;
    await expect(ollamaJsonModel(settings, html)(call)).rejects.toMatchObject({ category: "invalid_output" });
    const slow = (async () => { throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }); }) as typeof fetch;
    await expect(ollamaJsonModel(settings, slow)(call)).rejects.toMatchObject({ category: "timeout", status: 504 });
    const refused = (async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:11434"); }) as typeof fetch;
    await expect(ollamaJsonModel(settings, refused)(call)).rejects.toMatchObject({ category: "unavailable", status: 503 });
    const loading = (async () => new Response("model is loading", { status: 503 })) as typeof fetch;
    await expect(ollamaJsonModel(settings, loading)(call)).rejects.toMatchObject({ category: "http" });
    await expect(ollamaJsonModel({ ...settings, model: "" }, refused)(call)).rejects.toMatchObject({ category: "not_configured" });
    await expect(ollamaJsonModel({ ...settings, model: "" }, refused)(call)).rejects.toBeInstanceOf(ModelError);
  });
});

const TYPES = ["int", "varchar", "datetime2", "decimal", "bit", "nvarchar", "bigint", "date"];
const wideObject = (columns: number): DiscoveredObject => ({ name: "ops.vw_MessageLog", type: "view",
  columns: Array.from({ length: columns }, (_, index) => ({ name: `Column${index + 1}`, type: TYPES[index % TYPES.length]!, maxLength: 40 })) });

/** A driver that reports one view and answers profiling with plausible aggregates. */
function driverFor(object: DiscoveredObject, fail?: () => Error | null): SqlDriver & { queries: string[] } {
  const queries: string[] = [];
  return {
    queries,
    async test() { return { serverVersion: "16.0 (fake)" }; },
    async discover() { return [object]; },
    async query(_connection, sql): Promise<SqlQueryResult> {
      queries.push(sql);
      const problem = fail?.();
      if (problem) throw problem;
      if (sql.includes("GROUP BY")) return { columns: ["value", "n"], rows: [["A", 6], ["B", 4]], truncated: false };
      const aliases = [...sql.matchAll(/ AS (total|n\d+|d\d+|lo\d+|hi\d+|av\d+|ln\d+|sl\d+|sh\d+)\b/gu)].map((match) => match[1]!);
      return { columns: aliases, rows: [aliases.map((alias) => alias === "total" ? 10 : alias.startsWith("d") ? 2 : 1)], truncated: false };
    },
  };
}

/** A model that describes exactly the columns it is asked about, and records each request. */
function describingModel(options: { omit?: (name: string, call: number) => boolean; overflowAbove?: number; extraSynonyms?: boolean } = {}) {
  const requests: Array<{ columns: string[]; summary: boolean; maxOutputTokens: number | undefined }> = [];
  const model: JsonModel = async <T>(input: Parameters<JsonModel>[0]) => {
    const evidence = JSON.parse(input.user.slice(input.user.indexOf("\n") + 1, input.user.lastIndexOf("\n\n"))) as { describe?: Array<{ name: string }>; columns?: Array<{ name: string }> };
    const asked = evidence.describe ?? evidence.columns ?? [];
    const summary = input.system.startsWith("You summarize");
    requests.push({ columns: asked.map(({ name }) => name), summary, maxOutputTokens: input.maxOutputTokens });
    if (!summary && options.overflowAbove && asked.length > options.overflowAbove) throw new ModelError(502, "truncated", "The local model's reply was cut. Send less at once.");
    const columns = asked.filter(({ name }) => !options.omit?.(name, requests.length)).map(({ name }) => ({
      name, description: `What ${name} holds`, role: "dimension", observedValues: [], unresolvedQuestions: [],
      synonyms: options.extraSynonyms ? Array.from({ length: 12 }, (_, index) => `word ${index}`) : [name.toLowerCase()],
    }));
    const value = summary ? { objectDescription: "A log of messages", grain: "one message", candidateMetrics: [], warnings: [] }
      : evidence.describe ? { columns } : { objectDescription: "A log", grain: "one row", candidateMetrics: [], warnings: [], columns };
    return { value: input.parse(value) as T, model: "fake-7b", attempts: 1, usage: { promptTokens: 900, outputTokens: 700, ms: 3, calls: 1 } };
  };
  return { model, requests };
}

async function proposing(object: DiscoveredObject, jsonModel: JsonModel, fail?: () => Error | null) {
  const driver = driverFor(object, fail);
  const fixture = platformFixture({ sqlDriver: driver, jsonModel });
  const { platform, people } = fixture;
  const connector = platform.sql.saveConnector({ name: "Ops", host: "sql.test", database: "Ops", username: "reader", password: "not-a-real-password" }, people.admin);
  const { snapshot } = await platform.discovery.snapshot(connector.id, people.admin);
  return { fixture, platform, people, driver, snapshot, connector };
}

describe("the metadata agent on a view wider than one model call", () => {
  it("describes forty columns in batches of ten and one summary, and every column comes back", async () => {
    const { model, requests } = describingModel();
    const { platform, people, snapshot } = await proposing(wideObject(40), model);
    await platform.profiler.profile(snapshot.id, "ops.vw_MessageLog", { sampleRows: 100, topValues: 5, timeoutMs: 5_000 }, people.admin);
    const proposed = await platform.metadataAgent.propose(snapshot.id, "ops.vw_MessageLog", people.admin);
    expect(COLUMN_BATCH).toBe(10);
    expect(requests.map(({ columns, summary }) => [columns.length, summary])).toEqual([[10, false], [10, false], [10, false], [10, false], [40, true]]);
    expect(requests[0]!.maxOutputTokens).toBe(2_800);
    expect(proposed.proposal.columns.map(({ name }) => name).sort()).toEqual(wideObject(40).columns.map(({ name }) => name).sort());
    expect(proposed.proposal.warnings).toEqual([]);
    expect(proposed.provenance).toMatchObject({ promptVersion: METADATA_PROMPT_VERSION, calls: 5, promptTokens: 4_500, outputTokens: 3_500 });
    expect(platform.audit.list({ action: "catalog.propose" })[0]!.detail).toMatchObject({ calls: 5, columns: 40 });
  });

  it("still makes one call for a view that fits in one", async () => {
    const { model, requests } = describingModel();
    const { platform, people, snapshot } = await proposing(wideObject(10), model);
    await platform.metadataAgent.propose(snapshot.id, "ops.vw_MessageLog", people.admin);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.columns).toHaveLength(10);
  });

  it("asks again for columns the model left out, and records the ones still missing instead of making them up", async () => {
    // The model never describes Column7, and forgets Column13 the first time it is asked. (A snapshot keeps columns in
    // name order, so the first batch is Column1 and Column10 to Column18, the second Column19 and Column2 to Column9.)
    const { model, requests } = describingModel({ omit: (name, callNumber) => name === "Column7" || (name === "Column13" && callNumber === 1) });
    const { platform, people, snapshot } = await proposing(wideObject(20), model);
    const proposed = await platform.metadataAgent.propose(snapshot.id, "ops.vw_MessageLog", people.admin);
    expect(requests.map(({ columns }) => columns.length)).toEqual([10, 1, 10, 1, 20]);
    expect(requests[1]!.columns).toEqual(["Column13"]);
    expect(requests[3]!.columns).toEqual(["Column7"]);
    expect(proposed.proposal.columns).toHaveLength(20);
    expect(proposed.proposal.columns.find(({ name }) => name === "Column13")!.description).toBe("What Column13 holds");
    // Column7 is in the proposal with nothing claimed about it but what its type says.
    expect(proposed.proposal.columns.find(({ name }) => name === "Column7")).toMatchObject({ description: "", synonyms: [], observedValues: [], role: "dimension" });
    expect(proposed.proposal.warnings).toEqual(["The model did not describe Column7: it has no description yet."]);
  });

  it("halves a batch whose reply is cut, and trims a reply that says too much instead of failing it", async () => {
    const { model, requests } = describingModel({ overflowAbove: 5, extraSynonyms: true });
    const { platform, people, snapshot } = await proposing(wideObject(20), model);
    const proposed = await platform.metadataAgent.propose(snapshot.id, "ops.vw_MessageLog", people.admin);
    expect(requests.filter(({ summary }) => !summary).map(({ columns }) => columns.length)).toEqual([10, 5, 5, 10, 5, 5]);
    expect(proposed.proposal.columns).toHaveLength(20);
    // Twelve synonyms came back for each column; eight are kept and nothing was rejected for it.
    expect(proposed.proposal.columns.every(({ synonyms }) => synonyms.length === 8)).toBe(true);
  });

  it("returns the pending proposal for the same evidence without asking the model, unless told to", async () => {
    const { model, requests } = describingModel();
    const { platform, people, snapshot } = await proposing(wideObject(6), model);
    const first = await platform.metadataAgent.propose(snapshot.id, "ops.vw_MessageLog", people.admin);
    const again = await platform.metadataAgent.propose(snapshot.id, "ops.vw_MessageLog", people.admin);
    expect(again.id).toBe(first.id);
    expect(requests).toHaveLength(1);
    expect(platform.metadataAgent.list()).toHaveLength(1);
    // New evidence (a profile) is a new question for the model; so is asking for a fresh one.
    await platform.profiler.profile(snapshot.id, "ops.vw_MessageLog", { sampleRows: 100, topValues: 5, timeoutMs: 5_000 }, people.admin);
    expect((await platform.metadataAgent.propose(snapshot.id, "ops.vw_MessageLog", people.admin)).id).not.toBe(first.id);
    await platform.metadataAgent.propose(snapshot.id, "ops.vw_MessageLog", people.admin, { force: true });
    expect(requests).toHaveLength(3);
  });

  it("records why the model failed when it cannot be reached at all", async () => {
    const down: JsonModel = async () => { throw new ModelError(504, "timeout", "The local model did not answer within 120 seconds."); };
    const { platform, people, snapshot } = await proposing(wideObject(6), down);
    await expect(platform.metadataAgent.propose(snapshot.id, "ops.vw_MessageLog", people.admin)).rejects.toMatchObject({ category: "timeout", status: 504 });
    expect(platform.audit.list({ action: "catalog.propose" })[0]).toMatchObject({ outcome: "error", detail: { category: "timeout", object: "ops.vw_MessageLog" } });
    expect(platform.metadataAgent.list()).toEqual([]);
  });
});

describe("profiling that fails, and types it must not aggregate", () => {
  it("says why a profile failed, and writes none of it", async () => {
    let failing: string | null = null;
    const { platform, people, snapshot, driver } = await proposing(wideObject(8), describingModel().model,
      () => failing && driver.queries.length > 2 ? new Error(failing) : null);
    const policy = { sampleRows: 100, topValues: 5, timeoutMs: 5_000 };
    failing = "The SELECT permission was denied on the object 'vw_MessageLog', database 'Ops', schema 'ops'.";
    const refused = platform.profiler.profile(snapshot.id, "ops.vw_MessageLog", policy, people.admin);
    await expect(refused).rejects.toBeInstanceOf(PlatformError);
    await expect(refused).rejects.toMatchObject({ status: 502, message: expect.stringMatching(/^Profiling ops\.vw_MessageLog failed: The SELECT permission was denied.* The connection's login may not read this view/u) as unknown });
    // The statistics query had succeeded; a value query failed. Nothing was kept from the half that worked.
    expect(platform.profiler.get(snapshot.id, "ops.vw_MessageLog")).toEqual([]);
    expect(platform.audit.list({ action: "schema.profile" })[0]).toMatchObject({ outcome: "error", detail: { object: "ops.vw_MessageLog" } });
    failing = null;
    expect(await platform.profiler.profile(snapshot.id, "ops.vw_MessageLog", policy, people.admin)).toHaveLength(8);
    expect(platform.profiler.profiledAt(snapshot.id, "ops.vw_MessageLog")).toEqual(expect.any(Number) as unknown);
  });

  it("never asks SQL Server to count or measure a type it cannot, whatever the column is called", () => {
    // Named like identifiers, but a row version, a document and an image cannot be counted distinct or measured.
    for (const [name, type] of [["RowVersionKey", "timestamp"], ["DocumentRef", "xml"], ["PhotoId", "varbinary"], ["NotesId", "text"], ["ShapeKey", "geography"]] as const) {
      expect(strategyFor({ name, type }).strategy, `${name} ${type}`).toBe("schema_only");
    }
    expect(strategyFor({ name: "OrderId", type: "int" }).strategy).toBe("identifier");
    expect(strategyFor({ name: "BatchRef", type: "varchar", maxLength: 36 }).strategy).toBe("identifier");
    expect(strategyFor({ name: "RowGuid", type: "uniqueidentifier" }).strategy).toBe("identifier");
  });

  it("counts the values of an integer code, so its meanings can be asked for", async () => {
    const object: DiscoveredObject = { name: "ops.vw_Messages", type: "view", columns: [{ name: "Status", type: "int" }, { name: "Segments", type: "int" }] };
    const { platform, people, snapshot, driver } = await proposing(object, describingModel().model);
    const profiles = await platform.profiler.profile(snapshot.id, "ops.vw_Messages", { sampleRows: 100, topValues: 5, timeoutMs: 5_000 }, people.admin);
    expect(profiles.find(({ column }) => column === "Status")).toMatchObject({ strategy: "numeric", coded: true, distinctInSample: 2, topValues: [{ value: "A", count: 6 }, { value: "B", count: 4 }] });
    expect(driver.queries[0]).toContain("COUNT(DISTINCT s.[Status]) AS d");
    // One statistics query, then one value query per coded column: three statements for two columns.
    expect(driver.queries).toHaveLength(3);
  });
});

describe("structure changes the fingerprint used to miss", () => {
  const before: DiscoveredObject[] = [{ name: "dbo.vw_Invoices", type: "view", columns: [
    { name: "Amount", type: "decimal", nullable: false, precision: 10, scale: 2 }, { name: "Code", type: "varchar", nullable: true, maxLength: 10 }, { name: "IssuedAt", type: "datetime2", nullable: false, precision: 7 }] }];
  const resized: DiscoveredObject[] = [{ name: "dbo.vw_Invoices", type: "view", columns: [
    { name: "Amount", type: "decimal", nullable: false, precision: 18, scale: 4 }, { name: "Code", type: "varchar", nullable: true, maxLength: 40 }, { name: "IssuedAt", type: "datetime2", nullable: false, precision: 7 }] }];

  it("sees a decimal or a text column change size, and tells one view's change from another's", () => {
    expect(columnSignature(before[0]!.columns[0]!)).toBe("decimal(10,2) not null");
    expect(columnSignature(before[0]!.columns[1]!)).toBe("varchar(10) null");
    expect(fingerprint(resized)).not.toBe(fingerprint(before));
    expect(diffSnapshots(before, resized).changedColumns).toEqual([
      { object: "dbo.vw_Invoices", column: "Amount", change: "size", from: "10,2", to: "18,4" }, { object: "dbo.vw_Invoices", column: "Code", change: "size", from: "10", to: "40" }]);
    const other: DiscoveredObject = { name: "dbo.vw_Other", type: "view", columns: [{ name: "Id", type: "int" }] };
    expect(objectFingerprint(before[0]!)).toBe(objectFingerprint({ ...before[0]!, description: "Edited on the server" }));
    expect(fingerprint([...before, other])).not.toBe(fingerprint(before));
    expect(objectFingerprint(before[0]!)).not.toBe(objectFingerprint(resized[0]!));
  });

  it("does not call a snapshot taken before sizes were read a change", () => {
    const old: DiscoveredObject[] = [{ name: "dbo.vw_Invoices", type: "view", columns: before[0]!.columns.map(({ name, type }) => ({ name, type })) }];
    expect(diffSnapshots(old, before)).toEqual({ addedObjects: [], removedObjects: [], changedColumns: [] });
  });
});
