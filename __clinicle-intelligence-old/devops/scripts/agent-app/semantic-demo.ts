// A walkthrough of the semantic layer on a synthetic latch history, with nothing to install or connect: an in-memory
// database stands in for SQL Server, and no model is used. It shows a word nobody defined ("lift") becoming approved,
// versioned knowledge, and then being reused by someone else in other words.
//
//   node --experimental-strip-types devops/scripts/agent-app/semantic-demo.ts
//
// The same steps, with assertions, are be/ai/server/agent-platform/semantic/semantic.latch.test.ts.
import type { MetricDefinition } from "../../../be/ai/shared/semantic.ts";
import { duckDriver, LATCH_VIEW, latchTable, semanticFixture } from "../../../be/ai/server/agent-platform/semantic/semantic.testkit.ts";

const say = (step: string, detail: unknown = "") => console.log(`\n== ${step}\n${typeof detail === "string" ? detail : JSON.stringify(detail, null, 2)}`);

// Saturday 3 January 2026, 09:00 UTC.
const driver = await duckDriver([latchTable()]);
const fx = semanticFixture({ driver, now: () => Date.UTC(2026, 0, 3, 9, 0, 0) });
const { semantic, people, platform } = fx;
const connector = fx.connect("Plant historian");
semantic.roles.save({ stewards: { everyone: false, teams: [], people: ["carol@clinic.test"] }, approvers: { everyone: false, teams: [], people: ["bob@clinic.test"] }, fourEyes: true }, people.admin);

const run = await semantic.onboarding.start({ connectorId: connector.id, objects: [LATCH_VIEW], useModel: false, audience: { everyone: true, teams: [], people: [] }, catalogName: "Latches" }, people.admin);
say("A. The administrator onboards dbo.vw_LatchHistory. The run stops and waits for people.", { status: run.status, proposals: run.summary.proposed, nodeMilliseconds: run.metrics.nodes });
say("B. It asks only what a number depends on:", semantic.clarifications.list({ status: "open" }).map(({ ambiguityType, question, why }) => ({ ambiguityType, question, why })));

const time = semantic.clarifications.list({ status: "open" }).find(({ ambiguityType }) => ambiguityType === "time_basis")!;
await semantic.answer(time.id, { kind: "option", optionId: "EventTime", time: { column: "EventTime", storedAs: "utc", timezone: "UTC" } }, people.carol);
await semantic.decideClarification(time.id, true, people.bob, "Confirmed with the plant historian");
const catalog = platform.sql.listMappingSets()[0]!;
fx.bot("latches", connector.id, [catalog.id], [LATCH_VIEW]);
say("C. Carol (onboarding specialist) says which column places a reading in time; Bob (data owner) approves. A catalog exists.", { catalog: catalog.name, version: catalog.version, status: catalog.status });

const asked = await fx.ask("latches", people.alice, "How many lifts were completed on 2026-01-01?");
say("D. Alice (analyst) asks about lifts. Nobody has defined a lift, so no query runs and the data team is asked.", { status: asked.status, outcome: asked.outcome, text: asked.text });

const explained = await semantic.answer(asked.clarificationId!, { kind: "definition", text: "One completed lift corresponds to a 0 → 1 transition for a particular LatchID." }, people.carol);
const metric = explained.definitions.find(({ kind }) => kind === "metric")!;
say("E. Carol explains it in her own words. It is read into a typed rule and checked against the rows. It is not knowledge yet.", {
  read: explained.answer.extracted, checks: explained.answer.validation.issues, rule: (metric.body as MetricDefinition).metric.transition, status: metric.status,
});
const stillWaiting = await fx.ask("latches", people.alice, "How many lifts on 2026-01-01?", "a2");
say("F. Explained is not approved: the question still waits, and it is the same question, not a second one.", { outcome: stillWaiting.outcome, sameQuestion: stillWaiting.clarificationId === asked.clarificationId, text: stillWaiting.text });

const decided = await semantic.decideClarification(asked.clarificationId!, true, people.bob, "Matches the maintenance manual");
say("G. Bob approves. The definition is versioned, published into the catalog, and findable by its words.", {
  definitions: decided.definitions.map(({ kind, status, version, decidedBy }) => ({ kind, status, version, decidedBy })),
  catalogVersion: platform.sql.approvedMappingSet(catalog.id)!.version, history: semantic.registry.history(metric.id).map(({ decision, actor, role, comment }) => ({ decision, actor, role, comment })),
});

const resumed = await semantic.resumeAsk(asked.runId!, people.alice, (botId) => platform.authorizer.grantsFor(people.alice, botId));
say("H. Alice's first question continues from where it waited.", { outcome: resumed.outcome, text: resumed.text, sql: resumed.sql });
const reused: Record<string, string> = {};
for (const question of ["number of completed lifts on 2026-01-02", "lift count yesterday", "How many lifts were there between 2026-01-01 and 2026-01-02?", "How many completed lifts in total?"]) {
  reused[question] = (await fx.ask("latches", people.bob, question, question)).text;
}
say("I. Bob asks in other words, in other conversations. The approved definition answers; nobody is asked again.", { answers: reused, questionsEverAsked: semantic.clarifications.list().length });

await driver.setTable({ ...latchTable(), columns: latchTable().columns.map((column) => column.name === "State" ? { ...column, type: "varchar", maxLength: 8 } : column), rows: latchTable().rows.map((row) => [row[0], row[1], row[2], String(row[3]), row[4]]) });
await platform.discovery.snapshot(connector.id, people.admin);
const blocked = await fx.ask("latches", people.alice, "lift count on 2026-01-01", "a3");
say("J. The State column changes type. The definition is marked stale and no longer answers.", { outcome: blocked.outcome, text: blocked.text });
semantic.registry.revalidate(metric.id, people.bob, "Still 0 and 1, now stored as text");
say("K. Bob confirms the rule against the new structure, and it answers again.", { text: (await fx.ask("latches", people.alice, "lift count on 2026-01-01", "a4")).text });
platform.close();
