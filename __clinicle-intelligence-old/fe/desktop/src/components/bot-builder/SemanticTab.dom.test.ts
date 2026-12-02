// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PlatformOverview } from "./api";
import { setLocale } from "@/lib/i18n";

const fixture = vi.hoisted(() => ({ sent: [] as Array<{ method: string; path: string; body?: unknown }>, can: { answer: true, approve: true, manage: true } }));

vi.mock("@/state/api", () => {
  class ApiError extends Error {
    status: number;
    body?: Record<string, unknown>;
    constructor(message: string, status: number, body?: Record<string, unknown>) { super(message); this.status = status; this.body = body; }
  }
  const nobody = { everyone: false, teams: [], people: [] };
  const definition = (id: string, kind: string, status: string, body: unknown, extra: Record<string, unknown> = {}) => ({
    id, version: 1, kind, conceptKey: "completed_lift", connectorId: "c1", object: "dbo.vw_LatchHistory", status, body, signature: {}, evidence: [], staleReason: null,
    mappingSetId: null, publishedVersion: null, createdBy: "carol@clinic.test", createdAt: 1, decidedBy: null, decidedAt: null, ...extra,
  });
  const question = (id: string, ambiguityType: string, status: string, extra: Record<string, unknown> = {}) => ({
    id, subject: id, conceptKey: null, ambiguityType, question: `Question ${id}?`, why: "A count depends on it.", options: [], context: {}, status, runId: null, assignedTo: null,
    timesAsked: 1, createdBy: "admin", createdAt: 1, updatedAt: 1, expiresAt: null, answers: [], definitionIds: [], ...extra,
  });
  const overview = () => ({
    roles: { stewards: nobody, approvers: nobody, fourEyes: false }, can: fixture.can,
    counts: { approved: 2, proposed: 0, pendingApproval: 1, openClarifications: 2, blocked: 0, stale: 1 },
    ...(fixture.can.answer || fixture.can.approve ? { index: { store: "milvus", vectors: "on", model: "qwen3-embedding:0.6b", collection: "semantic_glossary_qwen3_embedding_0_6b", entries: 5, synced: 3,
      pending: 1, processing: 0, retryable: 0, failed: 1, problem: "Milvus at 127.0.0.1:19530 did not answer (TimeoutError)", lastSyncedAt: 1 } } : {}),
    definitions: [
      definition("met_1", "metric", "pending_approval", { conceptKey: "completed_lift", connectorId: "c1", metric: { id: "completed_lift", name: "Completed lifts", description: "", object: "dbo.vw_LatchHistory",
        aggregation: "transition_count", transition: { entity: "LatchID", state: "State", from: ["0"], to: ["1"], orderBy: "EventTime", count: "transitions", duplicates: "collapse", missingPrevious: "exclude", lookbackDays: 30 } } }),
      definition("map_1", "mapping", "stale", { conceptKey: "status_delivered", connectorId: "c1", object: "dbo.vw_Messages", column: "Status", role: "code_value", value: { stored: "3", label: "Delivered", aliases: [] } },
        { staleReason: "dbo.vw_Messages.Status was int null and is now varchar(8) null" }),
    ],
    clarifications: [
      question("clr_codes", "coded_values", "open", { question: "What do the values of Status mean in dbo.vw_Messages?", context: { column: "Status", values: [{ value: "3", count: 6 }, { value: "2", count: 2 }] } }),
      question("clr_time", "time_basis", "open", { options: [{ id: "CreatedAt", label: "CreatedAt", consequence: "" }, { id: "DeliveredAt", label: "DeliveredAt", consequence: "" }] }),
      question("clr_lift", "unknown_term", "pending_approval", { question: "What does \"lifts\" mean in your data, and how is it counted?", timesAsked: 3, definitionIds: ["met_1"], context: { askedQuestions: ["How many lifts yesterday?"] } }),
      question("clr_done", "unknown_term", "resolved"),
    ],
    runs: [{ id: "onb_1", kind: "onboarding", status: "failed", requestedBy: "admin", connectorId: "c1", objects: ["dbo.vw_Messages"], mappingSetId: null, step: "discover_schema",
      summary: { reused: 4, blocked: [{ subject: "dbo.vw_Refunds", reason: "dbo.vw_Refunds is not a view this connection's login can read." }] },
      error: { category: "unavailable", message: "Schema discovery failed: Login failed." }, metrics: { nodes: {}, modelCalls: 0, promptTokens: 0, outputTokens: 0 }, createdAt: 1, updatedAt: 1, expiresAt: null }],
    examples: [],
  });
  return {
    ApiError,
    api: async (path: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      if (method !== "GET") fixture.sent.push({ method, path, ...(body ? { body } : {}) });
      const route = path.replace("/api/agent-platform/semantic", "");
      if (route === "/overview") return overview();
      if (route === "/runs/ask_1/resume") return { status: "answered", outcome: "completed", text: "Completed lifts: 4.", value: 4, runId: "ask_1" };
      if (method !== "GET") return {};
      throw new Error(`unexpected ${method} ${path}`);
    },
  };
});

const { SemanticTab } = await import("./SemanticTab");
const { AnalyticsAnswerView } = await import("./AnalyticsAnswerView");

const overview: PlatformOverview = {
  workspaceId: "ws", bots: [], spaces: [], tools: [], teams: [], libraries: [], mappingSets: [],
  connectors: [{ id: "c1", name: "Reporting", disabled: false } as unknown as PlatformOverview["connectors"][number]],
  people: [{ key: "p_bob", email: "bob@clinic.test", name: "Bob", admin: false }],
};

let host: HTMLDivElement;
let root: Root;
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const find = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const click = async (element: HTMLElement | null | undefined) => { flushSync(() => element!.click()); await settle(); };
const setValue = async (element: Element | null, value: string) => {
  const input = element as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
  const proto = input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(input, value);
  flushSync(() => input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? "change" : "input", { bubbles: true })));
  await settle();
};
const sent = (suffix: string) => fixture.sent.find(({ path }) => path.endsWith(suffix));
const render = async (element: ReturnType<typeof createElement>) => { flushSync(() => root.render(element)); await settle(); };

beforeEach(() => {
  setLocale("en");
  fixture.sent = [];
  fixture.can = { answer: true, approve: true, manage: true };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { flushSync(() => root.unmount()); host.remove(); });

describe("Bot Builder → Meaning", () => {
  it("shows what waits for a person, and sends each answer and decision as that person made it", async () => {
    await render(createElement(SemanticTab, { overview, onChanged: () => {} }));
    expect(find("meaning-summary")!.textContent).toContain("Approved: 2");
    expect(find("meaning-summary")!.textContent).toContain("Out of date: 1");
    // The vector index is behind: said in plain words with the reason, with a way for an administrator to try again.
    expect(find("meaning-index")!.textContent).toContain("1 glossary entries could not be written to the vector database: Milvus at 127.0.0.1:19530 did not answer (TimeoutError)");
    await click(find("meaning-index-retry"));
    expect(fixture.sent.at(-1)).toEqual({ method: "POST", path: "/api/agent-platform/semantic/index/retry", body: {} });
    // A settled question is not in the inbox.
    expect(find("question-clr_done")).toBeNull();

    // What a stored code means: one field per value, sent as the meanings the person typed and nothing else.
    expect(find("send-clr_codes")!.hasAttribute("disabled")).toBe(true);
    await setValue(find("value-clr_codes-3"), "Delivered");
    await click(find("send-clr_codes"));
    expect(sent("/clarifications/clr_codes/answer")!.body).toEqual({ kind: "definition", values: { 3: "Delivered" } });
    await click(find("unknown-clr_time"));
    expect(fixture.sent.at(-1)).toMatchObject({ path: "/api/agent-platform/semantic/clarifications/clr_time/answer", body: { kind: "unknown" } });
    // Which date a row counts on: the column, how it is stored and the zone go together.
    await setValue(find("option-clr_time"), "DeliveredAt");
    await click(find("send-clr_time"));
    expect(fixture.sent.at(-1)!.body).toEqual({ kind: "option", optionId: "DeliveredAt", time: { column: "DeliveredAt", storedAs: "utc", timezone: "UTC" } });

    // An explained word shows what was read from the answer, and waits for the decision.
    const lift = find("question-clr_lift")!;
    expect(lift.textContent).toContain("Times asked: 3");
    expect(lift.textContent).toContain("How many lifts yesterday?");
    expect(lift.textContent).toContain("Calculation: Completed lifts");
    expect(find("send-clr_lift")).toBeNull();
    await click(find("approve-clr_lift"));
    expect(sent("/clarifications/clr_lift/approve")).toMatchObject({ method: "POST" });

    // A definition whose column changed says why, and is confirmed again against the new structure.
    expect(find("definition-map_1")!.textContent).toContain("was int null and is now varchar(8) null");
    await click(find("revalidate-map_1"));
    expect(sent("/definitions/map_1/revalidate")).toBeDefined();
    await click(find("approve-met_1"));
    expect(sent("/definitions/met_1/approve")!.body).toEqual({ version: 1 });

    // Onboarding names the views and who a new catalog is for; a failed run says why and can be tried again.
    expect(find("run-onb_1")!.textContent).toContain("Schema discovery failed: Login failed.");
    expect(find("run-onb_1")!.textContent).toContain("dbo.vw_Refunds is not a view this connection's login can read.");
    await setValue(find("onboard-views"), "dbo.vw_Messages, dbo.vw_Invoices");
    await click(find("onboard-start"));
    expect(sent("/semantic/onboarding")!.body).toEqual({ connectorId: "c1", objects: ["dbo.vw_Messages", "dbo.vw_Invoices"], audience: { everyone: false, teams: [], people: [] } });
    await click(find("roles-four-eyes"));
    await click(find("roles-save"));
    expect(sent("/semantic/roles")!.body).toMatchObject({ fourEyes: true });
  });

  it("gives someone who only explains no way to decide, and someone with neither right only the glossary", async () => {
    fixture.can = { answer: true, approve: false, manage: false };
    await render(createElement(SemanticTab, { overview, onChanged: () => {} }));
    expect(find("approve-clr_lift")).toBeNull();
    expect(find("question-clr_lift")!.textContent).toContain("Waiting for a data owner to approve.");
    expect(find("approve-met_1")).toBeNull();
    expect(find("meaning-onboard")).toBeNull();
    expect(find("meaning-roles")).toBeNull();
    // Someone who explains sees that the index is behind, and has no button to act on it.
    expect(find("meaning-index")).not.toBeNull();
    expect(find("meaning-index-retry")).toBeNull();
    expect(find("send-clr_codes")).not.toBeNull();
  });

  it("lets a waiting answer be checked again in place", async () => {
    const waiting = { status: "clarify" as const, outcome: "needs_clarification" as const, text: "\"lifts\" is not defined yet.", runId: "ask_1", clarificationId: "clr_lift", clarify: { question: "?", options: [] } };
    await render(createElement(AnalyticsAnswerView, { answer: waiting, onPick: () => {} }));
    expect(host.textContent).toContain("is not defined yet");
    await click(find("answer-check-again"));
    expect(sent("/runs/ask_1/resume")).toBeDefined();
    expect(host.textContent).toContain("Completed lifts: 4.");
    expect(find("answer-check-again")).toBeNull();
    // An ordinary answer has nothing to check again.
    await render(createElement(AnalyticsAnswerView, { answer: { status: "answered" as const, text: "Messages: 4." }, onPick: () => {} }));
    expect(find("answer-check-again")).toBeNull();
  });
});
