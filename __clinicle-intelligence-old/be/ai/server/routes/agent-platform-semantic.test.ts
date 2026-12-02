// The semantic layer through its HTTP routes: what each kind of person can reach, and that a session's scope gives
// nobody the right to explain or approve.
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";

import type { Principal } from "../agent-platform/principal.ts";
import { duckDriver, LATCH_VIEW, latchTable, semanticFixture } from "../agent-platform/semantic/semantic.testkit.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import { createAgentPlatformRoutes } from "./agent-platform.ts";
import { PASS } from "./table.ts";

const NOW = Date.UTC(2026, 0, 3, 9, 0, 0);
const BASE = "/api/agent-platform/semantic";
const session = (scopes: Array<"admin" | "client">, email: string): RequestAuth => ({
  kind: "session", via: "cookie", scopes,
  session: { id: `s-${email}`, tokenHash: "x".repeat(64), label: email, scopes, createdAt: 0, lastSeenAt: 0, expiresAt: Date.now() + 60_000, email },
});
const admin = session(["client", "admin"], "admin@clinic.test");
const [alice, bob, carol] = ["alice", "bob", "carol"].map((name) => session(["client"], `${name}@clinic.test`)) as [RequestAuth, RequestAuth, RequestAuth];

async function harness() {
  const fixture = semanticFixture({ driver: await duckDriver([latchTable()]), now: () => NOW });
  const principalOf = (auth: RequestAuth): Principal => auth.kind === "session"
    ? { workspaceId: fixture.workspaceId, kind: "person", id: `p_${auth.session.email}`, email: auth.session.email ?? null, admin: auth.scopes.includes("admin") }
    : { ...fixture.people.owner, platformOwner: true };
  const routes = createAgentPlatformRoutes({
    platform: fixture.platform, principalOf,
    bots: () => [...fixture.bots.values()], people: () => [], libraries: () => [], currentAudience: () => ({ everyone: true, people: [] }),
  });
  async function request(auth: RequestAuth, method: string, path: string, body?: unknown) {
    let status = 0;
    let answer: unknown;
    const res = { setHeader() {}, headersSent: false, writableEnded: false } as unknown as ServerResponse;
    const out = await routes({
      req: {} as IncomingMessage, res, url: new URL(`http://127.0.0.1${path}`), path: path.split("?")[0]!, method, auth,
      json: ((_res: ServerResponse, code: number, value: unknown) => { status = code; answer = value; }) as never,
      readBody: (async () => body) as never,
    });
    return { status, answer: answer as Record<string, unknown>, passed: out === PASS };
  }
  return { fixture, request };
}

describe("the semantic layer's routes", () => {
  it("takes a word from unknown to answered over HTTP, each step by the person allowed to take it", async () => {
    const { fixture, request } = await harness();
    const connector = fixture.connect();
    // Carol explains, Bob approves; nobody's session scope says so, the roles do.
    expect((await request(alice, "PUT", `${BASE}/roles`, { stewards: { everyone: false, teams: [], people: [] }, approvers: { everyone: true, teams: [], people: [] }, fourEyes: false })).status).toBe(403);
    expect((await request(admin, "PUT", `${BASE}/roles`, { stewards: { everyone: false, teams: [], people: ["carol@clinic.test"] }, approvers: { everyone: false, teams: [], people: ["bob@clinic.test"] }, fourEyes: true })).status).toBe(200);
    expect((await request(carol, "POST", `${BASE}/onboarding`, { connectorId: connector.id, objects: [LATCH_VIEW] })).status).toBe(403);
    const started = await request(admin, "POST", `${BASE}/onboarding`, { connectorId: connector.id, objects: [LATCH_VIEW], useModel: false, audience: { everyone: true, teams: [], people: [] }, catalogName: "Latches" });
    expect(started.answer.run).toMatchObject({ status: "needs_clarification", kind: "onboarding" });
    const runId = (started.answer.run as { id: string }).id;

    // An analyst sees the glossary and nothing of the work in progress.
    expect((await request(alice, "GET", `${BASE}/clarifications`)).status).toBe(403);
    expect((await request(alice, "GET", `${BASE}/onboarding/${runId}`)).status).toBe(403);
    expect((await request(alice, "GET", `${BASE}/overview`)).answer).toMatchObject({ can: { answer: false, approve: false, manage: false }, definitions: [], clarifications: [], runs: [] });
    expect((await request(alice, "GET", `${BASE}/glossary`)).answer).toEqual({ concepts: [] });

    const open = (await request(carol, "GET", `${BASE}/clarifications?status=open`)).answer.clarifications as Array<{ id: string; ambiguityType: string }>;
    const time = open.find(({ ambiguityType }) => ambiguityType === "time_basis")!;
    const answered = await request(carol, "POST", `${BASE}/clarifications/${time.id}/answer`, { kind: "option", optionId: "EventTime", time: { column: "EventTime", storedAs: "utc", timezone: "UTC" } });
    expect(answered.answer).toMatchObject({ duplicate: false, clarification: { status: "pending_approval" } });
    // The steward cannot approve, the approver can; a body that is not an answer is refused as such.
    expect((await request(carol, "POST", `${BASE}/clarifications/${time.id}/approve`, {})).status).toBe(403);
    expect((await request(carol, "POST", `${BASE}/clarifications/${time.id}/answer`, { kind: "definition", sql: "SELECT 1" })).status).toBe(400);
    expect((await request(bob, "POST", `${BASE}/clarifications/${time.id}/approve`, { comment: "Confirmed" })).answer).toMatchObject({ clarification: { status: "resolved" } });

    const catalog = fixture.platform.sql.listMappingSets()[0]!;
    fixture.bot("latches", connector.id, [catalog.id], [LATCH_VIEW]);
    const asked = await request(alice, "POST", "/api/agent-platform/analytics/ask", { botId: "latches", question: "How many lifts were completed on 2026-01-01?", conversationId: "c1" });
    expect(asked.answer).toMatchObject({ status: "clarify", outcome: "needs_clarification" });
    const { runId: askRun, clarificationId } = asked.answer as { runId: string; clarificationId: string };
    // The question waits: it cannot be resumed into an answer, and only its asker can see it.
    expect((await request(alice, "POST", `${BASE}/runs/${askRun}/resume`)).answer).toMatchObject({ status: "clarify", outcome: "needs_clarification" });
    expect((await request(bob, "POST", `${BASE}/runs/${askRun}/resume`)).status).toBe(404);
    expect((await request(alice, "GET", `${BASE}/runs/${askRun}`)).answer.run).toMatchObject({ kind: "analytics", status: "needs_clarification" });

    await request(carol, "POST", `${BASE}/clarifications/${clarificationId}/answer`, { kind: "definition", text: "One completed lift corresponds to a 0 → 1 transition for a particular LatchID." });
    const detail = (await request(bob, "GET", `${BASE}/clarifications/${clarificationId}`)).answer as { definitions: Array<{ id: string; kind: string; version: number }> };
    const metric = detail.definitions.find(({ kind }) => kind === "metric")!;
    const concept = detail.definitions.find(({ kind }) => kind === "concept")!;
    // Each definition is decided on its own: approving the word does not approve its calculation.
    expect((await request(bob, "POST", `${BASE}/definitions/${concept.id}/approve`, { version: 1 })).answer.definition).toMatchObject({ status: "approved" });
    expect((await request(alice, "POST", `${BASE}/runs/${askRun}/resume`)).answer).toMatchObject({ status: "clarify", outcome: "pending_approval" });
    expect((await request(bob, "POST", `${BASE}/definitions/${metric.id}/approve`, { version: 7 })).status).toBe(404);
    const approved = await request(bob, "POST", `${BASE}/definitions/${metric.id}/approve`, { version: 1, comment: "Per the maintenance manual" });
    expect(approved.answer.definition).toMatchObject({ status: "approved", publication: { active: true } });

    const resumed = await request(alice, "POST", `${BASE}/runs/${askRun}/resume`);
    expect(resumed.answer).toMatchObject({ status: "answered", outcome: "completed", value: 4, sourceName: "Latches", sourceRange: { from: "2026-01-01", to: "2026-01-01" } });
    // A reader gets the number and where it came from, never the statement or how it was planned.
    expect(Object.keys(resumed.answer)).not.toEqual(expect.arrayContaining(["sql", "provenance", "queryPlan", "plan"]));
    expect((await request(admin, "POST", "/api/agent-platform/analytics/ask", { botId: "latches", question: "lift count on 2026-01-02", conversationId: "c2" })).answer)
      .toMatchObject({ value: 1, sql: expect.stringContaining("LAG") as unknown, queryPlan: { aggregation: "transition_count", definitionId: metric.id, definitionVersion: 1 } });

    // The glossary is the organization's: every member reads approved concepts, and resolves words against what they are granted.
    expect(((await request(alice, "GET", `${BASE}/glossary`)).answer.concepts as Array<{ body: { name: string } }>).map(({ body }) => body.name)).toContain("Completed lift");
    const found = (await request(alice, "POST", `${BASE}/resolve`, { query: "lifts" })).answer.hits as Array<{ kind: string; authoritative: boolean }>;
    expect(found.filter(({ authoritative }) => authoritative).map(({ kind }) => kind).sort()).toEqual(["concept", "example", "metric"]);
    expect((await request(bob, "GET", `${BASE}/definitions/${metric.id}`)).answer).toMatchObject({ history: [{ decision: "approved", actor: "bob@clinic.test", comment: "Per the maintenance manual" }, { decision: "submitted", actor: "carol@clinic.test" }] });
    expect((await request(alice, "GET", `${BASE}/definitions/${metric.id}`)).status).toBe(404);
    expect((await request(bob, "GET", `${BASE}/definitions?kind=metric&status=approved`)).answer.definitions).toHaveLength(1);

    // The asker says the answer was right; a steward's word makes the example verified.
    const feedback = await request(alice, "POST", `${BASE}/feedback`, { queryId: "aq_missing", question: "x", verdict: "correct" });
    expect(feedback.status).toBe(404);
    const examples = (await request(carol, "GET", `${BASE}/examples`)).answer.examples as Array<{ id: string; status: string }>;
    expect(examples.map(({ status }) => status)).toEqual(["verified"]);
    expect((await request(alice, "POST", `${BASE}/examples/${examples[0]!.id}/review`, { verdict: "incorrect" })).status).toBe(403);
    expect((await request(carol, "POST", `${BASE}/examples/${examples[0]!.id}/review`, { verdict: "incorrect" })).answer.example).toMatchObject({ status: "rejected", feedback: { incorrect: 1 } });

    // Reading the structure again finds nothing stale; an unknown route is nobody's.
    expect((await request(admin, "POST", `${BASE}/revalidate/${connector.id}`)).answer).toMatchObject({ unchanged: true, stale: [] });
    expect((await request(carol, "POST", `${BASE}/revalidate/${connector.id}`)).status).toBe(403);
    expect((await request(admin, "GET", `${BASE}/nothing`)).status).toBe(404);
    expect((await request(alice, "GET", `${BASE}/nothing`)).status).toBe(403);
  });

  it("lets a member's session reach only the routes whose handlers check the person's own right", () => {
    const client = (method: string, path: string) => requiredScope(method, `${BASE}/${path}`);
    for (const [method, path] of [
      ["GET", "overview"], ["GET", "glossary"], ["POST", "resolve"], ["POST", "feedback"], ["GET", "clarifications"], ["GET", "clarifications/clr_1"],
      ["POST", "clarifications/clr_1/answer"], ["POST", "clarifications/clr_1/approve"], ["POST", "clarifications/clr_1/resolve-conflict"], ["GET", "definitions/met_1"],
      ["POST", "definitions"], ["POST", "definitions/met_1/approve"], ["POST", "definitions/met_1/revalidate"], ["POST", "runs/ask_1/resume"], ["GET", "runs/ask_1"],
      ["POST", "examples/ex_1/review"], ["GET", "onboarding/onb_1"], ["POST", "onboarding/onb_1/advance"], ["GET", "index"],
    ] as const) expect(client(method, path), `${method} ${path}`).toBe("client");
    // Starting, retrying or cancelling onboarding, naming who explains and approves, and re-reading a connection stay an administrator's.
    for (const [method, path] of [["POST", "onboarding"], ["POST", "onboarding/onb_1/retry"], ["POST", "onboarding/onb_1/cancel"], ["PUT", "roles"], ["GET", "roles"], ["POST", "revalidate/sc_1"], ["DELETE", "definitions/met_1"],
      ["POST", "index/sync"], ["POST", "index/retry"], ["POST", "index/repair"], ["POST", "index/reindex"]] as const) {
      expect(client(method, path), `${method} ${path}`).toBe("admin");
    }
  });

  it("shows the vector index's state to people who explain or approve, and lets only an administrator act on it", async () => {
    const { request, fixture } = await harness();
    fixture.semantic.roles.save({ stewards: { everyone: false, teams: [], people: ["carol@clinic.test"] }, approvers: { everyone: false, teams: [], people: [] }, fourEyes: false }, fixture.people.admin);
    const seen = await request(carol, "GET", `${BASE}/index`);
    expect(seen.status).toBe(200);
    // No embedding model is chosen in this workspace: the index says so instead of pretending to be in step.
    expect(seen.answer).toMatchObject({ status: { store: "memory", vectors: "off", pending: 0, failed: 0 }, jobs: [] });
    expect((await request(alice, "GET", `${BASE}/index`)).status).toBe(403);
    expect((await request(admin, "POST", `${BASE}/index/sync`, {})).answer).toMatchObject({ result: { vectors: "off", completed: 0 }, status: { vectors: "off" } });
    expect((await request(admin, "POST", `${BASE}/index/reindex`, {})).status).toBe(409);
    expect((await request(admin, "POST", `${BASE}/index/drop`, {})).status).toBe(404);
    for (const action of ["sync", "retry", "repair", "reindex"]) expect((await request(carol, "POST", `${BASE}/index/${action}`, {})).status).toBe(403);
  });
});
