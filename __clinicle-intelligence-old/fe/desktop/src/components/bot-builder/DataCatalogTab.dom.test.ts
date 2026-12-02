// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PlatformOverview } from "./api";
import { setLocale } from "@/lib/i18n";

const fixture = vi.hoisted(() => ({ sent: [] as Array<{ method: string; path: string; body?: unknown }>, profiled: false }));

vi.mock("@/state/api", () => {
  class ApiError extends Error {
    status: number;
    body?: Record<string, unknown>;
    constructor(message: string, status: number, body?: Record<string, unknown>) { super(message); this.status = status; this.body = body; }
  }
  const objects = [{ name: "ops.vw_Messages", type: "view", description: "One row per message", columns: [
    { name: "Channel", type: "nvarchar", maxLength: 20 }, { name: "Recipient", type: "nvarchar", maxLength: 200 }, { name: "SentAt", type: "datetime2" },
  ] }];
  const snapshot = { id: "snap_1", connectorId: "c1", fingerprint: "abcdef0123456789", objects, takenBy: "owner", takenAt: 1 };
  const profiles = [
    { column: "Channel", type: "nvarchar", strategy: "categorical", reason: "a short text code", sampled: 8, nullFraction: 0, distinctInSample: 2, topValues: [{ value: "SMS", count: 5 }, { value: "Email", count: 3 }] },
    { column: "Recipient", type: "nvarchar", strategy: "schema_only", reason: "classified restricted", sampled: 8 },
    { column: "SentAt", type: "datetime2", strategy: "temporal", reason: "a date or time", sampled: 8, nullFraction: 0, min: "2026-11-01", max: "2026-11-16" },
  ];
  const proposal = {
    id: "prop_1", snapshotId: "snap_1", connectorId: "c1", object: "ops.vw_Messages", status: "pending", createdAt: 1, reviewedBy: null, mappingSetId: null,
    provenance: { model: "qwen2.5:7b-instruct", promptVersion: "metadata-v1", fingerprint: "abcdef", attempts: 1, evidence: [] },
    proposal: {
      objectDescription: "Messages sent to customers", grain: "one message", warnings: [], rejected: ["Channel: Fax was never observed"],
      columns: [
        { name: "Channel", description: "How it was sent", role: "dimension", synonyms: ["medium"], observedValues: ["SMS", "Email"], unresolvedQuestions: [] },
        { name: "Recipient", description: "Who it went to", role: "identifier", synonyms: [], observedValues: [], unresolvedQuestions: [] },
      ],
      candidateMetrics: [{ name: "Messages sent", description: "", aggregation: "count", column: null, filterColumn: null, filterValues: [] }],
    },
  };
  return {
    ApiError,
    api: async (path: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      if (method !== "GET") fixture.sent.push({ method, path, ...(body ? { body } : {}) });
      const route = path.replace("/api/agent-platform", "");
      if (route === "/analytics/settings") return { ollamaUrl: "http://127.0.0.1:11434", model: "qwen2.5:7b-instruct", planner: "auto", timeoutMs: 120_000 };
      if (route === "/analytics/history") return { queries: [] };
      if (route === "/analytics/alias-suggestions") return { suggestions: [], index: { model: null, available: false, problem: null, entries: null, indexed: null } };
      if (route === "/sql/connectors/c1/snapshots" && method === "GET") return { snapshots: [] };
      if (route === "/sql/connectors/c1/snapshots") return { snapshot, previous: null, unchanged: false, diff: { addedObjects: [], removedObjects: [], changedColumns: [] }, impact: [] };
      if (route === "/sql/connectors/c1/check") {
        return { checks: [{ id: "login", status: "pass", detail: "Signed in." }, { id: "read_only", status: "fail", detail: "The login can write: db_datawriter." }] };
      }
      if (route === "/sql/snapshots/snap_1") return { snapshot, impact: [] };
      if (route.startsWith("/sql/snapshots/snap_1/profiles/")) return { profiles: fixture.profiled ? profiles : [] };
      if (route === "/sql/snapshots/snap_1/profile") return { profiles };
      if (route === "/sql/snapshots/snap_1/propose") return proposal;
      if (route === "/sql/proposals") return { proposals: [proposal] };
      if (route === "/sql/proposals/prop_1/accept") return { id: "map_1", name: "Messages", version: 1, status: "draft" };
      if (route === "/analytics/ask") {
        return {
          status: "answered", text: "4 messages were sent yesterday.", value: 4, sql: "SELECT COUNT_BIG(*) AS value FROM [ops].[vw_Messages] WHERE [SentAt] >= @p0 AND [SentAt] < @p1",
          provenance: { queryId: "aq_1", mappingSetId: "map_1", semanticVersion: 2, botVersion: 1, planner: "deterministic",
            timeRange: { from: "2026-11-15T21:00:00", to: "2026-11-16T21:00:00", timezone: "Asia/Amman" }, executedAt: 1, rows: 1, durationMs: 12 },
        };
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
  };
});

const { DataCatalogTab } = await import("./DataCatalogTab");

const overview: PlatformOverview = {
  workspaceId: "ws",
  bots: [{ id: "sql-bot", name: "Ops", description: "", botType: "analytics", publishedVersion: 1, state: "active", draftVersion: null, orchestratorId: null }],
  spaces: [], tools: [], teams: [], libraries: [],
  connectors: [{ id: "c1", name: "Reporting", host: "127.0.0.1", port: 1433, database: "Reporting", username: "reader", hasPassword: true, encrypt: true,
    trustServerCertificate: false, maxRows: 500, timeoutMs: 15_000, disabled: false, lastTestedAt: null, serverVersion: null } as unknown as PlatformOverview["connectors"][number]],
  mappingSets: [],
  people: [{ key: "owner", email: null, name: "This computer's owner", admin: true }],
};

let host: HTMLDivElement;
let root: Root;
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const find = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const click = async (element: HTMLElement | null | undefined) => { flushSync(() => element!.click()); await settle(); };
const byText = (text: string) => [...host.querySelectorAll<HTMLElement>("button")].find((button) => button.textContent?.includes(text));
const setValue = async (element: Element | null, value: string) => {
  const input = element as HTMLInputElement | HTMLSelectElement;
  const proto = input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(input, value);
  flushSync(() => input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? "change" : "input", { bubbles: true })));
  await settle();
};
const sent = (suffix: string) => fixture.sent.find(({ path }) => path.endsWith(suffix));

beforeEach(async () => {
  setLocale("en");
  fixture.sent = [];
  fixture.profiled = false;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  flushSync(() => root.render(createElement(DataCatalogTab, { overview, onChanged: () => {} })));
  await settle();
});
afterEach(() => { flushSync(() => root.unmount()); host.remove(); });

describe("the data catalog", () => {
  it("shows each connection check, and profiles a view with a column the owner marked never to sample", async () => {
    await click(find("catalog-check"));
    expect(find("catalog-checks")?.textContent).toContain("Read-only login");
    expect(find("catalog-checks")?.textContent).toContain("The login can write: db_datawriter.");

    await click(find("catalog-snapshot"));
    expect(find("catalog-diff")?.textContent).toBe("This is the first snapshot of this connection.");
    await click(byText("ops.vw_Messages"));
    expect(find("catalog-propose")).toHaveProperty("disabled", true);
    await click(host.querySelector<HTMLInputElement>('input[aria-label="Never sample Recipient"]'));
    await click(find("catalog-profile"));
    expect(sent("/sql/snapshots/snap_1/profile")?.body).toEqual({ object: "ops.vw_Messages", sampleRows: 10_000, topValues: 20, classifications: { Recipient: "restricted" } });
    expect(find("catalog-object")?.textContent).toContain("SMS (5), Email (3)");
    expect(find("catalog-object")?.textContent).toContain("not a random sample");

    await click(find("catalog-propose"));
    expect(sent("/propose")?.body).toEqual({ object: "ops.vw_Messages" });
  });

  it("accepts a proposal into a draft with the business time zone, and never approves it", async () => {
    fixture.profiled = true;
    await click(find("review-prop_1"));
    const roleOf = (column: string) => [...host.querySelectorAll("[data-testid=catalog-review] tbody tr")].find((row) => row.firstElementChild?.textContent === column)?.children[1]?.textContent;
    expect(roleOf("Recipient")).toBe("Left out");
    expect(roleOf("Channel")).toBe("dimension");
    expect(find("catalog-review")?.textContent).toContain("Messages sent to customers");
    expect(find("catalog-review")?.textContent).toContain("Dropped suggestions: 1");
    await setValue(host.querySelector('select[aria-label="Time column"]'), "SentAt");
    await setValue(find("catalog-timezone"), "Asia/Amman");
    await click(find("catalog-accept"));
    expect(sent("/accept")?.body).toMatchObject({ name: "ops.vw_Messages catalog", includeSynonyms: true, time: { column: "SentAt", storedAs: "utc", timezone: "Asia/Amman" } });
    expect(find("catalog-accepted")?.textContent).toContain("a draft");
    expect(fixture.sent.some(({ path }) => path.includes("/approve"))).toBe(false);
  });

  it("asks a question as the member and shows how it was answered", async () => {
    await setValue(find("catalog-question"), "How many messages were sent yesterday?");
    await click(find("catalog-ask-submit"));
    expect(sent("/analytics/ask")?.body).toMatchObject({ botId: "sql-bot", question: "How many messages were sent yesterday?" });
    const answer = find("catalog-answer")?.textContent ?? "";
    expect(answer).toContain("4 messages were sent yesterday.");
    expect(answer).toContain("map_1 · v2");
    expect(answer).toContain("Asia/Amman");
    expect(answer).toContain("COUNT_BIG(*)");
  });
});
