// The required end-to-end scenario on a synthetic latch history: the system does not know what a "lift" is, a business
// expert explains it, a data owner approves it, and from then on anyone in the organization can ask about lifts in their
// own words. Every count below is produced by the compiled SQL running on the rows in semantic.testkit.ts.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { beforeAll, describe, expect, it } from "vitest";

import type { MetricDefinition } from "../../../shared/semantic.ts";
import { memorySecrets, unscoped } from "../platform.testkit.ts";
import { duckDriver, LATCH_ROWS, LATCH_VIEW, latchTable, semanticFixture, type DuckDriver, type SemanticFixture } from "./semantic.testkit.ts";

// Saturday 3 January 2026, 09:00 UTC: "yesterday" is 2 January.
const NOW = Date.UTC(2026, 0, 3, 9, 0, 0);
const EXPLANATION = "One completed lift corresponds to a 0 → 1 transition for a particular LatchID.";

async function plant(options: { rows?: unknown[][]; database?: string; dataDir?: string; secrets?: ReturnType<typeof memorySecrets> } = {}) {
  const driver = await duckDriver([latchTable(options.rows ?? LATCH_ROWS)]);
  const fx = semanticFixture({ driver, now: () => NOW, ...(options.database ? { database: options.database } : {}), ...(options.dataDir ? { dataDir: options.dataDir } : {}), ...(options.secrets ? { secrets: options.secrets } : {}) });
  return { driver, fx };
}

/** Onboards the view, settles its time column, publishes a bot over it, and names Dana the only approver. */
async function onboarded(fx: SemanticFixture) {
  const { semantic, people, platform } = fx;
  const connector = fx.connect();
  semantic.roles.save({ stewards: { everyone: false, teams: [], people: ["carol@clinic.test"] }, approvers: { everyone: false, teams: [], people: ["bob@clinic.test"] }, fourEyes: true }, people.admin);
  const run = await semantic.onboarding.start({ connectorId: connector.id, objects: [LATCH_VIEW], useModel: false, audience: { everyone: true, teams: [], people: [] }, catalogName: "Latches" }, people.admin);
  const time = semantic.clarifications.list({ status: "open" }).find(({ ambiguityType }) => ambiguityType === "time_basis")!;
  await semantic.answer(time.id, { kind: "option", optionId: "EventTime", time: { column: "EventTime", storedAs: "utc", timezone: "UTC" } }, people.carol);
  await semantic.decideClarification(time.id, true, people.bob, "Confirmed with the plant historian");
  // An administrator adds the site as a column people may break numbers down by, the way catalogs are edited by hand.
  const published = platform.sql.listMappingSets()[0]!;
  platform.sql.saveMappingSet({ connectorId: connector.id, name: published.name, audience: published.audience, definition: { ...published.definition,
    objects: published.definition.objects.map((object) => ({ ...object, columns: [...object.columns, { name: "Site", description: "Where the latch is", role: "dimension" as const, synonyms: ["site"] }] })) } }, people.admin, published.id);
  const catalog = platform.sql.approveMappingSet(published.id, people.admin, "Site added");
  fx.bot("latches", connector.id, [catalog.id], [LATCH_VIEW]);
  return { connector, run, catalog };
}

describe("the latch history: an unknown word becomes approved, shared, executable knowledge", () => {
  let fx: SemanticFixture;
  let driver: DuckDriver;
  let connectorId = "";
  let clarificationId = "";
  let waitingRun = "";
  let metricId = "";

  beforeAll(async () => {
    ({ driver, fx } = await plant());
    connectorId = (await onboarded(fx)).connector.id;
  });

  it("does not know what a lift is: it asks the data team once and runs no query", async () => {
    const before = driver.calls.length;
    const answer = await fx.ask("latches", fx.people.alice, "How many lifts were completed on 2026-01-01?");
    expect(answer).toMatchObject({ status: "clarify", outcome: "needs_clarification" });
    expect(answer.value).toBeUndefined();
    expect(driver.calls.length).toBe(before);
    clarificationId = answer.clarificationId!;
    waitingRun = answer.runId!;
    const request = fx.semantic.clarifications.get(clarificationId)!;
    expect(request).toMatchObject({ ambiguityType: "unknown_term", status: "open", timesAsked: 1 });
    expect(request.context.askedQuestions).toEqual(["How many lifts were completed on 2026-01-01?"]);
    expect(fx.semantic.runs.get(waitingRun)).toMatchObject({ kind: "analytics", status: "needs_clarification" });

    // The same word again is the same question, not a second one.
    const again = await fx.ask("latches", fx.people.bob, "lifts completed yesterday?", "bob-1");
    expect(again.clarificationId).toBe(clarificationId);
    expect(fx.semantic.clarifications.get(clarificationId)!.timesAsked).toBe(2);
    expect(fx.semantic.clarifications.list({ status: "open" }).filter(({ ambiguityType }) => ambiguityType === "unknown_term")).toHaveLength(1);
  });

  it("keeps an analyst from explaining or approving, and audits the attempt", async () => {
    await expect(fx.semantic.answer(clarificationId, { kind: "definition", text: EXPLANATION }, fx.people.alice)).rejects.toMatchObject({ status: 403 });
    await expect(fx.semantic.decideClarification(clarificationId, true, fx.people.alice)).rejects.toMatchObject({ status: 403 });
    expect(fx.platform.audit.list({ targetKind: "clarification", targetId: clarificationId }).filter(({ outcome }) => outcome === "denied").map(({ action }) => action).sort())
      .toEqual(["semantic.answer", "semantic.approve"]);
  });

  it("reads the expert's explanation into a typed rule, checks it against the rows, and waits for approval", async () => {
    const { answer, definitions, request } = await fx.semantic.answer(clarificationId, { kind: "definition", text: EXPLANATION }, fx.people.carol);
    expect(answer.text).toBe(EXPLANATION);
    expect(answer.validation.status).toBe("valid");
    // Row 5 repeats row 4 exactly: found when the rule was checked, before anyone approved it.
    expect(answer.validation.issues.join(" ")).toMatch(/1 of 16 sampled rows repeat another row exactly; repeats count as one event/);
    expect(request.status).toBe("pending_approval");
    expect(definitions.map(({ kind, status }) => [kind, status])).toEqual([["concept", "pending_approval"], ["metric", "pending_approval"]]);
    const metric = definitions.find(({ kind }) => kind === "metric")!;
    metricId = metric.id;
    const body = metric.body as MetricDefinition;
    expect(body.metric).toMatchObject({
      aggregation: "transition_count", object: LATCH_VIEW,
      transition: { entity: "LatchID", state: "State", from: ["0"], to: ["1"], orderBy: "EventTime", count: "transitions", duplicates: "collapse", missingPrevious: "exclude", lookbackDays: 30 },
    });
    // A rule, not a query: nothing stored is SQL.
    expect(JSON.stringify(metric.body)).not.toMatch(/select|from\s+\[/iu);
    expect(metric.evidence.map(({ kind }) => kind)).toEqual(expect.arrayContaining(["clarification", "answer", "schema_snapshot", "profile", "validation"]));

    // Explained is not approved: the question still waits, and still no query runs.
    const before = driver.calls.length;
    const waiting = await fx.ask("latches", fx.people.alice, "How many lifts on 2026-01-01?", "alice-2");
    expect(waiting).toMatchObject({ status: "clarify", outcome: "pending_approval", clarificationId });
    expect(driver.calls.length).toBe(before);
    // The person who explained it may not also approve it.
    fx.semantic.roles.save({ stewards: { everyone: false, teams: [], people: ["carol@clinic.test"] }, approvers: { everyone: false, teams: [], people: ["bob@clinic.test", "carol@clinic.test"] }, fourEyes: true }, fx.people.admin);
    await expect(fx.semantic.decideClarification(clarificationId, true, fx.people.carol)).rejects.toMatchObject({ status: 403 });
  });

  it("publishes the approved rule as a versioned, governed catalog metric and indexes its words", async () => {
    const { request, definitions } = await fx.semantic.decideClarification(clarificationId, true, fx.people.bob, "Matches the maintenance manual");
    expect(request.status).toBe("resolved");
    expect(definitions.map(({ kind, status, version }) => [kind, status, version])).toEqual([["concept", "approved", 1], ["metric", "approved", 1]]);
    const approved = fx.semantic.registry.approved(metricId)!;
    expect(approved).toMatchObject({ decidedBy: "bob@clinic.test", status: "approved" });
    expect(approved.signature).toEqual({ LatchID: "int null", State: "int null", EventTime: "datetime2 null" });
    const catalog = fx.platform.sql.approvedMappingSet(approved.mappingSetId!)!;
    expect(catalog.version).toBe(approved.publishedVersion);
    expect(catalog.definition.metrics!.find(({ governed }) => governed?.definitionId === metricId)).toMatchObject({ name: "Completed lifts", governed: { version: 1 } });
    expect(fx.semantic.registry.history(metricId).map(({ decision, actor, role }) => [decision, actor, role])).toEqual([["approved", "bob@clinic.test", "approver"], ["submitted", "carol@clinic.test", "steward"]]);
    // The original explanation is still there, word for word, apart from what was approved.
    expect(fx.semantic.clarifications.get(clarificationId)!.answers.find(({ status }) => status === "accepted")).toMatchObject({ text: EXPLANATION, actor: "carol@clinic.test", actorRole: "steward" });
    const { hits } = await fx.semantic.resolve("lifts", fx.people.alice);
    expect(hits.filter(({ authoritative }) => authoritative).map(({ kind, title, how }) => [kind, title, how])).toEqual(expect.arrayContaining([["metric", "Completed lifts", "exact"], ["concept", "Completed lift", "exact"]]));
  });

  it("resumes the question that waited, and counts repeated transitions, duplicates and the day boundary correctly", async () => {
    const resumed = await fx.semantic.resumeAsk(waitingRun, fx.people.alice, (botId) => fx.platform.authorizer.grantsFor(fx.people.alice, botId));
    // Latch 1 twice (its 11:00 reading recorded twice counts once), latch 2 at 00:00:00, latch 3 at 17:00.
    expect(resumed).toMatchObject({ status: "answered", outcome: "completed", value: 4 });
    // Latch 3's first reading and latch 4's (last seen 92 days earlier) have no earlier state within the 30 days read.
    expect(resumed.caveats).toEqual(["2 events have no earlier state in the 30 days read before the period, so they are not counted."]);
    expect(resumed.text).toBe("Completed lifts: 4, on 2026-01-01 (UTC). 2 events have no earlier state in the 30 days read before the period, so they are not counted.");
    expect(fx.semantic.runs.get(waitingRun)!.status).toBe("completed");
    // The lift at exactly midnight belongs to 2 January, not 1 January.
    const yesterday = await fx.ask("latches", fx.people.alice, "completed lifts yesterday", "alice-3");
    expect(yesterday).toMatchObject({ value: 1, text: "Completed lifts: 1, on 2026-01-02 (UTC)." });
    expect(yesterday.caveats).toBeUndefined();
    // With all of history in reach, latch 4's lift is seen too; only latch 3's very first reading has no earlier state.
    expect(await fx.ask("latches", fx.people.alice, "How many completed lifts in total?", "alice-4")).toMatchObject({ value: 6, caveats: ["1 event has no earlier state on record, so it is not counted."] });
    const bySite = await fx.ask("latches", fx.people.alice, "completed lifts by site on 2026-01-01", "alice-5");
    expect(bySite.rows).toEqual([["A", "3"], ["B", "1"]]);
  });

  it("answers another person's phrasings from the shared definition, without asking anyone again", async () => {
    const questions = fx.semantic.clarifications.list().length;
    for (const [question, value] of [["number of completed lifts on 2026-01-02", 1], ["lift count on 2026-01-01", 4], ["How many lifts were there between 2026-01-01 and 2026-01-02?", 5]] as const) {
      expect(await fx.ask("latches", fx.people.bob, question, `bob-${question}`), question).toMatchObject({ status: "answered", outcome: "completed", value });
    }
    // The question that started it is now a verified example of the metric; the same words in another order are the same example.
    const examples = fx.semantic.index.examples({ status: "verified" });
    expect(examples.map(({ question, metricDefinitionId, clarificationId: from }) => [question, metricDefinitionId, from]).sort()).toEqual([
      ["How many lifts on 2026-01-01?", metricId, clarificationId], ["How many lifts were completed on 2026-01-01?", metricId, clarificationId]]);
    expect(JSON.stringify(examples)).not.toMatch(/select /iu);
    expect(fx.semantic.clarifications.list()).toHaveLength(questions);
    const reused = fx.platform.audit.list({ action: "analytics.ask" }).filter(({ outcome, detail }) => outcome === "allowed" && detail.definition === metricId);
    expect(reused.length).toBeGreaterThanOrEqual(4);
    expect(reused.every(({ detail }) => detail.reused === true)).toBe(true);
  });

  it("never lets an unapproved correction change the numbers", async () => {
    const approved = fx.semantic.registry.approved(metricId)!.body as MetricDefinition;
    const correction = fx.semantic.propose("metric", { ...approved, metric: { ...approved.metric, governed: undefined, transition: { ...approved.metric.transition!, from: ["1"], to: ["0"] } } }, fx.people.carol, { submit: true });
    expect(correction).toMatchObject({ id: metricId, version: 2, status: "pending_approval" });
    // Version 1 stays in force until someone approves version 2.
    expect(fx.semantic.registry.approved(metricId)!.version).toBe(1);
    expect(await fx.ask("latches", fx.people.alice, "lift count on 2026-01-01", "alice-6")).toMatchObject({ value: 4 });
    await fx.semantic.decideDefinition(metricId, 2, false, fx.people.bob, "A lowering is not a lift");
    expect(fx.semantic.registry.get(metricId)).toMatchObject({ version: 2, status: "rejected" });
    expect(fx.semantic.registry.approved(metricId)!.version).toBe(1);
  });

  it("stops answering when the column it reads changes, until a data owner confirms the rule again", async () => {
    await driver.setTable({ ...latchTable(), columns: latchTable().columns.map((column) => column.name === "State" ? { ...column, type: "varchar", maxLength: 8 } : column), rows: LATCH_ROWS.map((row) => [row[0], row[1], row[2], String(row[3]), row[4]]) });
    const taken = await fx.platform.discovery.snapshot(connectorId, fx.people.admin);
    expect(taken.diff.changedColumns).toEqual([{ object: LATCH_VIEW, column: "State", change: "type", from: "int", to: "varchar" }]);
    // Reading the changed structure is enough: what was approved on the changed column is marked stale at once, and only that.
    expect(fx.semantic.registry.versions(metricId).map(({ version, status, staleReason }) => [version, status, staleReason])).toEqual([
      [2, "rejected", null], [1, "stale", "dbo.vw_LatchHistory.State was int null and is now varchar(8) null"]]);
    expect(fx.semantic.registry.list({ status: "stale", latest: false }).map(({ id }) => id)).toEqual([metricId]);
    expect(fx.semantic.registry.counts()).toMatchObject({ stale: 1 });
    expect(fx.platform.audit.list({ action: "semantic.stale" }).map(({ targetId }) => targetId)).toEqual([metricId]);
    expect(fx.semantic.schemaChanged(connectorId, taken.snapshot, fx.people.admin)).toEqual([]);
    const before = driver.calls.length;
    const blocked = await fx.ask("latches", fx.people.alice, "lift count on 2026-01-01", "alice-7");
    expect(blocked).toMatchObject({ status: "unsupported", outcome: "blocked" });
    expect(blocked.text).toMatch(/approved against data that has since changed \(dbo\.vw_LatchHistory\.State was int null and is now varchar\(8\) null\)/);
    expect(driver.calls.length).toBe(before);
    // Its examples stop resolving questions with it.
    expect(fx.semantic.index.examples({ status: "verified" })).toEqual([]);
    expect(() => fx.semantic.registry.revalidate(metricId, fx.people.alice)).toThrow(/Only a data owner/);
    fx.semantic.registry.revalidate(metricId, fx.people.bob, "Still 0 and 1, now stored as text");
    expect(await fx.ask("latches", fx.people.alice, "lift count on 2026-01-01", "alice-8")).toMatchObject({ outcome: "completed", value: 4 });
  });
});

describe("the latch history: rules that cannot be read from the rows without help", () => {
  it("asks which column orders readings that share a moment, and uses it once told", async () => {
    // Latch 9 reads 0 and 1 at the same instant: which came first decides whether it lifted.
    const rows = [...LATCH_ROWS, [20, 9, "2026-01-01 06:00:00", 1, "C"], [21, 9, "2026-01-01 07:00:00", 0, "C"], [22, 9, "2026-01-01 07:00:00", 1, "C"]];
    const { fx } = await plant({ rows });
    await onboarded(fx);
    const asked = await fx.ask("latches", fx.people.alice, "How many lifts on 2026-01-01?");
    const first = await fx.semantic.answer(asked.clarificationId!, { kind: "definition", text: EXPLANATION }, fx.people.carol);
    expect(first.answer.validation).toMatchObject({ status: "incomplete" });
    expect(first.answer.validation.followUp).toMatch(/In 1 case one LatchID has two different State values at the same EventTime/);
    expect(first.definitions).toEqual([]);
    expect(first.request.status).toBe("open");
    const second = await fx.semantic.answer(asked.clarificationId!, { kind: "definition", text: "The tie-breaker is EventID." }, fx.people.carol);
    expect(second.answer.validation.status).toBe("valid");
    expect((second.definitions.find(({ kind }) => kind === "metric")!.body as MetricDefinition).metric.transition).toMatchObject({ entity: "LatchID", state: "State", tieBreakers: ["EventID"] });
    await fx.semantic.decideClarification(asked.clarificationId!, true, fx.people.bob);
    // Event 21 (down) comes before event 22 (up) at 07:00, so latch 9 lifted once: 4 + 1.
    expect(await fx.ask("latches", fx.people.alice, "lift count on 2026-01-01", "a2")).toMatchObject({ value: 5 });
  });

  it("counts a first reading as a lift only when the approved rule says to", async () => {
    const { fx } = await plant();
    await onboarded(fx);
    const asked = await fx.ask("latches", fx.people.alice, "How many lifts on 2026-01-01?");
    await fx.semantic.answer(asked.clarificationId!, { kind: "definition", text: EXPLANATION, metric: { transition: {
      entity: "LatchID", state: "State", from: ["0"], to: ["1"], orderBy: "EventTime", count: "entities", duplicates: "collapse", missingPrevious: "count", lookbackDays: 30 } } }, fx.people.carol);
    await fx.semantic.decideClarification(asked.clarificationId!, true, fx.people.bob);
    // Distinct latches that lifted on 1 January, a first reading in the up state counted: latches 1, 2, 3 and 4.
    const answer = await fx.ask("latches", fx.people.alice, "lift count on 2026-01-01", "a2");
    expect(answer).toMatchObject({ value: 4, caveats: ["2 events have no earlier state in the 30 days read before the period, so they are counted."] });
  });

  it("offers a definition it found by meaning as a choice, and never answers from similarity alone", async () => {
    // A stand-in embedding model: text about latches and lifts points one way, everything else another.
    const calls: Array<{ kind: string | undefined; texts: number }> = [];
    const embed = async (texts: string[], kind?: "passage" | "query") => {
      calls.push({ kind, texts: texts.length });
      return { model: "fake-embedding", vectors: texts.map((text) => /lift|latch/iu.test(text) ? [1, 0.1] : [0.1, 1]) };
    };
    const driver = await duckDriver([latchTable()]);
    const fx = semanticFixture({ driver, now: () => NOW, embed });
    await onboarded(fx);
    const asked = await fx.ask("latches", fx.people.alice, "How many lifts on 2026-01-01?");
    await fx.semantic.answer(asked.clarificationId!, { kind: "definition", text: EXPLANATION }, fx.people.carol);
    await fx.semantic.decideClarification(asked.clarificationId!, true, fx.people.bob);
    expect(await fx.semantic.index.sync()).toMatchObject({ failed: 0, retryable: 0, waiting: 0 });
    expect(fx.semantic.index.status()).toMatchObject({ store: "memory", vectors: "on", model: "fake-embedding", pending: 0 });
    expect(calls.every(({ kind }) => kind === "passage")).toBe(true);

    // None of these words is an approved synonym, so only the vectors can find the definition.
    const { hits } = await fx.semantic.resolve("how often did the latches go up", fx.people.alice);
    expect(hits.filter(({ how }) => how === "vector").map(({ kind, title, authoritative }) => [kind, title, authoritative])).toEqual(expect.arrayContaining([["metric", "Completed lifts", true]]));
    expect(calls.at(-1)).toEqual({ kind: "query", texts: 1 });
    const before = driver.calls.length;
    const offered = await fx.ask("latches", fx.people.alice, "how often did the latches go up on 2026-01-01?", "v1");
    expect(offered).toMatchObject({ status: "clarify", outcome: "needs_clarification", clarify: { question: "Did you mean one of these?", options: ["Completed lifts"] } });
    expect(offered.value).toBeUndefined();
    expect(driver.calls.length).toBe(before);
    // The person's choice, not the similarity, is what runs: the question is asked again with the approved name.
    expect(await fx.ask("latches", fx.people.alice, "how often did the latches go up on 2026-01-01? (Completed lifts)", "v1")).toMatchObject({ status: "answered", value: 4 });
    // A question about nothing the organization defined finds nothing, and is put to the data team as before.
    expect((await fx.semantic.resolve("what is the weather tomorrow", fx.people.alice)).hits.filter(({ how }) => how === "vector")).toEqual([]);
  });

  it("carries a waiting question across a restart of the server", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "semantic-restart-"));
    const database = join(dataDir, "agent-platform.db");
    // The connection's password lives in the vault, which outlives the process like the database does.
    const secrets = memorySecrets();
    const first = await plant({ database, dataDir, secrets });
    await onboarded(first.fx);
    const asked = await first.fx.ask("latches", first.fx.people.alice, "How many lifts were completed on 2026-01-01?");
    expect(asked.outcome).toBe("needs_clarification");
    first.fx.platform.close();

    // A new process: the same database file, nothing in memory.
    const second = await plant({ database, dataDir, secrets });
    const fx = second.fx;
    fx.addBot("latches");
    // The onboarding run still waits for what State's values mean; the question waits for "lift".
    expect(fx.semantic.start()).toBe(2);
    expect(fx.semantic.runs.get(asked.runId!)).toMatchObject({ status: "needs_clarification" });
    const explained = await fx.semantic.answer(asked.clarificationId!, { kind: "definition", text: EXPLANATION }, fx.people.carol);
    expect(explained.answer.validation).toMatchObject({ status: "valid" });
    await fx.semantic.decideClarification(asked.clarificationId!, true, fx.people.bob);
    const resumed = await fx.semantic.resumeAsk(asked.runId!, fx.people.alice, (botId) => fx.platform.authorizer.grantsFor(fx.people.alice, botId));
    expect(resumed).toMatchObject({ outcome: "completed", value: 4 });
    // Only the asker may resume it, and a finished question leaves no checkpoint behind.
    expect(unscoped(fx.platform.db).all("SELECT 1 FROM graph_checkpoints WHERE thread_id = ?", asked.runId!)).toEqual([]);
    await expect(fx.semantic.resumeAsk(asked.runId!, fx.people.bob, () => null)).rejects.toMatchObject({ status: 404 });
    fx.platform.close();
  });
});
