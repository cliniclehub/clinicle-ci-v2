// @vitest-environment happy-dom
// The Bot Builder in a real DOM against the server's answers: what it sends when the owner edits, publishes and creates.
// V2 has no governed knowledge spaces, so the builder offers no Knowledge tab and no RAG controls, and connections live in
// Settings → Databases.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { defaultCapabilityConfig } from "../../../../../be/ai/shared/agent-platform";
import { setLocale } from "@/lib/i18n";

const fixture = vi.hoisted(() => ({
  admin: true as boolean | null,
  sent: [] as Array<{ method: string; path: string; body?: unknown }>,
  published: false,
  config: "document" as "document" | "analytics",
}));

vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.admin }));
vi.mock("@/state/api", () => {
  class ApiError extends Error {
    status: number;
    body?: Record<string, unknown>;
    constructor(message: string, status: number, body?: Record<string, unknown>) { super(message); this.status = status; this.body = body; }
  }
  const draft = () => ({ botId: "doc", version: 1, status: "draft", config: defaultCapabilityConfig(fixture.config), configHash: "h", issues: null, validatedAt: null,
    createdBy: "owner", createdAt: 1, publishedBy: null, publishedAt: null, note: "" });
  const detail = () => ({ id: "doc", name: "Docs", description: "", botType: "document", publishedVersion: fixture.published ? 1 : null, state: fixture.published ? "active" : null,
    draftVersion: fixture.published ? null : 1, orchestratorId: null, draft: fixture.published ? null : draft(), published: fixture.published ? { ...draft(), status: "published" } : null });
  return {
    ApiError,
    api: async (path: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? "GET";
      if (method !== "GET") fixture.sent.push({ method, path, ...(init?.body ? { body: JSON.parse(init.body) } : {}) });
      if (path === "/api/agent-platform/overview") {
        return {
          workspaceId: "ws", bots: [{ id: "doc", name: "Docs", description: "", botType: "document", publishedVersion: null, state: null, draftVersion: 1, orchestratorId: null }],
          spaces: [{ id: "ks_policies", name: "Policies", description: "", classification: "internal", sources: [], audience: { everyone: true, teams: [], people: [] }, archived: false, documentCount: 2, passageCount: 9 }],
          connectors: [{ id: "c1", name: "Reporting", host: "sql.clinic.test", port: 1433, database: "Reporting", username: "reader", hasCredential: true, encrypt: true,
            trustServerCertificate: false, maxRows: 500, timeoutMs: 30_000, disabled: false }],
          mappingSets: [{ id: "map_1", version: 1, connectorId: "c1", name: "Messages", status: "approved", schemaHash: "h", audience: { everyone: true, teams: [], people: [] },
            approvedBy: "owner", approvedAt: 1, history: [{ action: "approve", actor: "owner", note: "", at: 1, version: 1 }],
            definition: { domain: "Messaging", objects: [{ name: "ops.vw_Messages", description: "", columns: [] }], entities: [], relationships: [], definitions: [], statusMappings: [], templates: [] } }],
          tools: [], teams: [], people: [{ key: "owner", email: null, name: "This computer's owner", admin: true }], libraries: [],
        };
      }
      if (path.endsWith("/versions")) return { versions: [] };
      if (path === "/api/bots") return { bot: { id: "new-bot" } };
      if (path.endsWith("/publish")) fixture.published = true;
      return detail();
    },
  };
});

const { BotBuilder } = await import("./BotBuilder");

let host: HTMLDivElement;
let root: Root;
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const mount = async (onOpenDatabases?: () => void) => { flushSync(() => root.render(createElement(BotBuilder, onOpenDatabases ? { onOpenDatabases } : {}))); await settle(); };
const find = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const byText = (text: string) => [...host.querySelectorAll<HTMLElement>("button")].find((button) => button.textContent?.includes(text));
const click = async (element: HTMLElement | null | undefined) => { flushSync(() => element!.click()); await settle(); };
const type = async (element: HTMLElement | null, value: string) => {
  const input = element as HTMLInputElement;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  flushSync(() => input.dispatchEvent(new Event("input", { bubbles: true })));
  await settle();
};

beforeEach(() => {
  setLocale("en");
  Object.assign(fixture, { admin: true, sent: [], published: false, config: "document" });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { flushSync(() => root.unmount()); host.remove(); });

describe("the Bot Builder", () => {
  it("tells a non-administrator it is admin-only and asks the server nothing", async () => {
    fixture.admin = false;
    await mount();
    expect(host.textContent).toContain("Only an administrator can create bots");
    expect(find("bot-list")).toBeNull();
    expect(fixture.sent).toEqual([]);
  });

  it("grants an approved mapping set and publishes: the draft carries the choice, then publish", async () => {
    fixture.config = "analytics";
    await mount();
    expect(find("bot-list")!.textContent).toContain("Docs");
    await click(byText("Docs"));
    expect(find("bot-editor")).not.toBeNull();
    const set = host.querySelector<HTMLInputElement>('[data-testid="memory-capabilities"] input[aria-label="Messages"]')!;
    expect(set.checked).toBe(false);
    await click(set);
    await click(find("publish"));
    expect(fixture.sent.map(({ method, path }) => `${method} ${path}`)).toEqual([
      "PUT /api/agent-platform/bots/doc/draft", "POST /api/agent-platform/bots/doc/publish",
    ]);
    const saved = fixture.sent[0]!.body as { config: ReturnType<typeof defaultCapabilityConfig> };
    expect(saved.config.capabilities.sqlKnowledge).toEqual({ enabled: true, mappingSetIds: ["map_1"] });
    expect(JSON.stringify(saved)).not.toMatch(/password/i);
  });

  it("offers no knowledge spaces: no Knowledge tab, no RAG controls, a note instead, and a way to turn RAG off in an old draft", async () => {
    await mount();
    expect([...host.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)).toEqual([
      "Bots", "SQL Server", "Data catalog", "Meaning", "Task tools", "Access groups", "Runs and approvals", "Audit",
    ]);
    expect(find("tab-knowledge")).toBeNull();
    await click(byText("Docs"));
    expect(find("cap-rag")).toBeNull();
    expect(host.querySelector('input[aria-label="Policies"]')).toBeNull();
    expect(find("rag-unavailable")!.textContent).toContain("Document knowledge (RAG) is not available in this version");

    // The draft was made before: RAG is on, so the note offers to turn it off.
    await click(find("rag-turn-off"));
    expect(find("rag-turn-off")).toBeNull();
    await click(find("save-draft"));
    expect(fixture.sent).toHaveLength(1);
    expect((fixture.sent[0]!.body as { config: ReturnType<typeof defaultCapabilityConfig> }).config.capabilities.rag).toMatchObject({ enabled: false, knowledgeSpaceIds: [] });
  });

  it("sends the published version it opened with the draft and the publish, so the server can refuse a stale copy", async () => {
    fixture.published = true;
    fixture.config = "analytics";
    await mount();
    await click(byText("Docs"));
    await click(host.querySelector<HTMLInputElement>('[data-testid="memory-capabilities"] input[aria-label="Messages"]'));
    await click(find("publish"));
    expect(fixture.sent.map(({ method, path, body }) => ({ method, path, baseVersion: (body as { baseVersion?: unknown } | undefined)?.baseVersion }))).toEqual([
      { method: "PUT", path: "/api/agent-platform/bots/doc/draft", baseVersion: 1 },
      { method: "POST", path: "/api/agent-platform/bots/doc/publish", baseVersion: 1 },
    ]);
  });

  it("creates a bot through the existing bot API and drafts its type's defaults", async () => {
    await mount();
    await click(find("create-bot"));
    await type(find("new-bot-name"), "Analytics");
    const select = find("create-bot-form")!.querySelector("select")!;
    select.value = "analytics";
    flushSync(() => select.dispatchEvent(new Event("change", { bubbles: true })));
    await settle();
    await click(find("create-bot-submit"));
    expect(fixture.sent[0]).toEqual({ method: "POST", path: "/api/bots", body: { name: "Analytics", description: "" } });
    expect(fixture.sent[1]).toMatchObject({ method: "PUT", path: "/api/agent-platform/bots/new-bot/draft", body: { config: defaultCapabilityConfig("analytics") } });
  });

  it("drafts a document assistant without document knowledge, which nothing here could grant", async () => {
    await mount();
    await click(find("create-bot"));
    await type(find("new-bot-name"), "Policies");
    await click(find("create-bot-submit"));
    const expected = defaultCapabilityConfig("document");
    expected.capabilities.rag.enabled = false;
    expect(fixture.sent[1]).toMatchObject({ method: "PUT", path: "/api/agent-platform/bots/new-bot/draft" });
    expect((fixture.sent[1]!.body as { config: unknown }).config).toEqual(expected);
  });

  it("lists the SQL Server connections with no form of its own, and opens Settings → Databases to manage them", async () => {
    const openDatabases = vi.fn();
    await mount(openDatabases);
    await click(find("tab-sql"));
    expect(find("connector-c1")!.textContent).toContain("Reporting · sql.clinic.test:1433/Reporting · reader");
    expect(find("sql-connections")!.querySelector("input")).toBeNull();
    expect(host.querySelector('input[type="password"]')).toBeNull();
    await click(find("open-databases"));
    expect(openDatabases).toHaveBeenCalledTimes(1);
    // The schema mappings keep V1's editor.
    await click(byText("New mapping set"));
    expect(find("mapping-definition")).not.toBeNull();
    expect(fixture.sent).toEqual([]);
  });
});
