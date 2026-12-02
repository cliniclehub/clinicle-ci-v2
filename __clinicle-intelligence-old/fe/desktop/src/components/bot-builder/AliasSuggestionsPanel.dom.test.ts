// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AliasSuggestion, CatalogIndexStatus } from "../../../../../be/ai/shared/catalog-search";
import type { PlatformOverview } from "./api";
import { setLocale } from "@/lib/i18n";

const word = (phrase: string, label: string, how: string, timesSeen: number): AliasSuggestion => ({
  mappingSetId: "ms_staff", kind: "value", ref: `role_${label.toLowerCase()}`, phrase, label, score: 0.7, how, timesSeen, status: "suggested", decidedBy: null,
  firstAt: Date.UTC(2026, 10, 18), lastAt: Date.UTC(2026, 10, 19),
});
const fixture = vi.hoisted(() => ({
  sent: [] as Array<{ method: string; path: string; body?: unknown }>,
  suggestions: [] as unknown[],
  index: { model: "qwen3-embedding:0.6b", available: true, problem: null, entries: null, indexed: null } as unknown,
  indexed: 9,
  refuse: null as string | null,
  changed: 0,
}));

vi.mock("@/state/api", () => {
  class ApiError extends Error {
    status: number;
    body?: Record<string, unknown>;
    constructor(message: string, status: number, body?: Record<string, unknown>) { super(message); this.status = status; this.body = body; }
  }
  return {
    ApiError,
    api: async (path: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      if (method !== "GET") fixture.sent.push({ method, path, ...(body ? { body } : {}) });
      const route = path.replace("/api/agent-platform", "");
      if (route === "/analytics/alias-suggestions") return { suggestions: fixture.suggestions, index: fixture.index };
      if (route === "/sql/mapping-sets/ms_staff/index" && method === "GET") return { ...(fixture.index as object), entries: 13, indexed: fixture.indexed };
      if (route === "/sql/mapping-sets/ms_staff/index") { fixture.indexed = 13; return { entries: 13, embedded: 4, model: "qwen3-embedding:0.6b" }; }
      if (route === "/analytics/alias-suggestions/approve" || route === "/analytics/alias-suggestions/dismiss") {
        if (fixture.refuse) throw new ApiError(fixture.refuse, 409);
        fixture.suggestions = (fixture.suggestions as AliasSuggestion[]).filter(({ phrase }) => phrase !== body!.phrase);
        return route.endsWith("approve") ? { status: "approved", draftVersion: 3 } : { status: "dismissed" };
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
  };
});

const { AliasSuggestionsPanel } = await import("./AliasSuggestionsPanel");

const overview = {
  workspaceId: "ws", bots: [], spaces: [], tools: [], teams: [], libraries: [], connectors: [], people: [],
  mappingSets: [{ id: "ms_staff", name: "Staff", version: 2, status: "approved" }],
} as unknown as PlatformOverview;

let host: HTMLDivElement;
let root: Root;
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const find = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const click = async (element: HTMLElement | null | undefined) => { flushSync(() => element!.click()); await settle(); };
const mount = async () => {
  flushSync(() => root.render(createElement(AliasSuggestionsPanel, { overview, onChanged: () => { fixture.changed++; } })));
  await settle();
};

beforeEach(() => {
  setLocale("en");
  Object.assign(fixture, { sent: [], refuse: null, changed: 0, indexed: 9,
    suggestions: [word("admin", "Administrator", "read", 4), word("kids", "Pediatrics", "offered", 1)],
    index: { model: "qwen3-embedding:0.6b", available: true, problem: null, entries: null, indexed: null } satisfies CatalogIndexStatus });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { flushSync(() => root.unmount()); host.remove(); });

describe("suggested words", () => {
  it("lists each word beside the entry it was matched to, how it was used and how often", async () => {
    await mount();
    const admin = find("word-admin")!.textContent!;
    expect(admin).toContain("admin");
    expect(admin).toContain("Administrator");
    expect(admin).toContain("Value");
    expect(admin).toContain("Staff");
    expect(admin).toContain("Used in an answer");
    expect(admin).toContain("4");
    expect(find("word-kids")!.textContent).toContain("Offered as a choice");
    expect(find("catalog-words-index")!.textContent).toBe("Search model: qwen3-embedding:0.6b");
    expect(host.querySelector('button[aria-label="Approve admin as another word for Administrator"]')).not.toBeNull();
  });

  it("approves a word into a draft, says which draft, and tells the page the mapping sets changed", async () => {
    await mount();
    await click(find("approve-word-admin"));
    expect(fixture.sent).toEqual([{ method: "POST", path: "/api/agent-platform/analytics/alias-suggestions/approve", body: { mappingSetId: "ms_staff", kind: "value", ref: "role_administrator", phrase: "admin" } }]);
    expect(find("catalog-words-note")!.textContent).toBe("Added admin to draft version 3 of Staff. Approve that mapping set to apply it.");
    expect(find("word-admin")).toBeNull();
    expect(find("word-kids")).not.toBeNull();
    expect(fixture.changed).toBe(1);
  });

  it("dismisses a word without touching any mapping set", async () => {
    await mount();
    await click(find("dismiss-word-kids"));
    expect(fixture.sent.at(-1)).toMatchObject({ path: "/api/agent-platform/analytics/alias-suggestions/dismiss", body: { phrase: "kids", ref: "role_pediatrics" } });
    expect(find("catalog-words-note")).toBeNull();
    expect(find("word-kids")).toBeNull();
  });

  it("shows the server's reason when a decision is refused, and keeps the word", async () => {
    fixture.refuse = "The catalog no longer has the entry this word was suggested for.";
    await mount();
    await click(find("approve-word-admin"));
    expect(host.querySelector('[role="alert"]')!.textContent).toContain("no longer has the entry");
    expect(find("word-admin")).not.toBeNull();
    expect(fixture.changed).toBe(0);
  });

  it("shows how much of each approved mapping set is indexed, and builds the rest on request", async () => {
    await mount();
    expect(host.textContent).toContain("9 of 13 entries indexed");
    await click(find("build-index-ms_staff"));
    expect(fixture.sent.at(-1)).toMatchObject({ method: "POST", path: "/api/agent-platform/sql/mapping-sets/ms_staff/index" });
    expect(host.textContent).toContain("13 of 13 entries indexed");
    expect(find("build-index-ms_staff")).toBeNull();
  });

  it("says when no search model is set or when it is not answering, and when there is nothing to review", async () => {
    Object.assign(fixture, { suggestions: [], index: { model: null, available: false, problem: null, entries: null, indexed: null } });
    await mount();
    expect(find("catalog-words-index")!.textContent).toBe("No search model is set, so only keywords are searched.");
    expect(host.textContent).toContain("No suggested words yet.");
    expect(host.textContent).not.toContain("entries indexed");
    flushSync(() => root.unmount());
    root = createRoot(host);
    Object.assign(fixture, { index: { model: "qwen3-embedding:0.6b", available: false, problem: "connect ECONNREFUSED", entries: null, indexed: null } });
    await mount();
    expect(find("catalog-words-index")!.textContent).toBe("The search model is not answering: connect ECONNREFUSED");
  });

  it("reads right in Arabic", async () => {
    setLocale("ar");
    await mount();
    expect(find("catalog-words")!.textContent).toContain("الكلمات المقترحة");
    expect(find("word-admin")!.textContent).toContain("استُخدمت في إجابة");
  });
});
