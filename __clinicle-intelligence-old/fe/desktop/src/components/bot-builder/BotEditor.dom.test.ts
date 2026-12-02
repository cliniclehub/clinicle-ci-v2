// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CAPABILITY_TYPES, defaultCapabilityConfig, type BotCapabilityConfig, type BotType, type EffectiveAccess, type ValidationIssue } from "../../../../../be/ai/shared/agent-platform";
import { setLocale } from "@/lib/i18n";
import type { PlatformOverview } from "./api";

const fixture = vi.hoisted(() => ({
  config: null as unknown as BotCapabilityConfig,
  issues: null as ValidationIssue[] | null,
  sent: [] as Array<{ method: string; path: string; body?: unknown }>,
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
      if (method !== "GET") fixture.sent.push({ method, path, ...(init?.body ? { body: JSON.parse(init.body) } : {}) });
      if (path.endsWith("/versions")) return { versions: [] };
      return {
        id: "clinic", name: "Clinic", description: "", botType: fixture.config.botType, publishedVersion: null, state: null, draftVersion: 1, orchestratorId: null,
        draft: { botId: "clinic", version: 1, status: "draft", config: fixture.config, configHash: "h", issues: fixture.issues, validatedAt: null,
          createdBy: "owner", createdAt: 1, publishedBy: null, publishedAt: null, note: "" },
        published: null,
      };
    },
  };
});

const { AccessView, BotEditor } = await import("./BotEditor");
const { BuilderPolicyTab } = await import("./BuilderPolicyTab");

const overview: PlatformOverview = {
  workspaceId: "ws",
  bots: [
    { id: "clinic", name: "Clinic", description: "", botType: "orchestrator", publishedVersion: null, state: null, draftVersion: 1, orchestratorId: null },
    { id: "dosage", name: "Dosage", description: "", botType: "document", publishedVersion: 1, state: "active", draftVersion: null, orchestratorId: null },
  ],
  spaces: [], connectors: [], mappingSets: [], tools: [], teams: [], people: [], libraries: [],
};

let host: HTMLDivElement;
let root: Root;
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const mount = async (type: BotType, onOpenAccessMap?: () => void) => {
  fixture.config = defaultCapabilityConfig(type);
  flushSync(() => root.render(createElement(BotEditor, { key: `${type}-${Boolean(onOpenAccessMap)}`, botId: "clinic", overview, onChanged: () => {}, ...(onOpenAccessMap ? { onOpenAccessMap } : {}) })));
  await settle();
};
const find = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const radio = (label: string) => [...host.querySelectorAll<HTMLElement>('[role="radio"]')].find((button) => button.textContent === label);
const click = async (element: HTMLElement | null | undefined) => { flushSync(() => element!.click()); await settle(); };

beforeEach(() => {
  setLocale("en");
  Object.assign(fixture, { issues: null, sent: [] });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { flushSync(() => root.unmount()); host.remove(); });

describe("an orchestrator's routing in the Bot Builder", () => {
  it("hides a restricted capability and lets an administrator explicitly remove it from the draft", async () => {
    fixture.config = defaultCapabilityConfig("orchestrator");
    const limited = { ...overview, builderPolicy: { revision: 1, modes: { delegation: "hidden" as const }, canManage: false } };
    flushSync(() => root.render(createElement(BotEditor, { botId: "clinic", overview: limited, onChanged: () => {} })));
    await settle();
    expect(find("cap-delegation")).toBeNull();
    expect(find("restricted-capabilities")).not.toBeNull();
    expect(find("publish")).toHaveProperty("disabled", true);
    await click(find("restricted-capabilities")!.querySelector("button"));
    expect(find("publish")).toHaveProperty("disabled", false);
    await click(find("save-draft"));
    expect(fixture.sent[0]!.body).toMatchObject({ config: { capabilities: { delegation: { enabled: false } } } });
  });

  it("routes to every bot each person may use by default, with no list, and saves a switch to the listed bots", async () => {
    await mount("orchestrator");
    expect(radio("Every bot each person may use")!.getAttribute("aria-checked")).toBe("true");
    expect(find("delegation-accessible")!.textContent).toContain("that this person may use");
    expect(host.querySelector('input[aria-label="Dosage"]')).toBeNull();

    await click(radio("Only the bots listed"));
    expect(find("delegation-accessible")).toBeNull();
    await click(host.querySelector<HTMLInputElement>('input[aria-label="Dosage"]'));
    await click(find("save-draft"));
    expect(fixture.sent).toHaveLength(1);
    expect(fixture.sent[0]).toMatchObject({ method: "PUT", path: "/api/agent-platform/bots/clinic/draft" });
    expect((fixture.sent[0]!.body as { config: BotCapabilityConfig }).config.capabilities.delegation).toEqual({ enabled: true, agentIds: ["dosage"], scope: "listed" });
  });

  it("shows each validation error beside the field it is about", async () => {
    fixture.issues = [
      { level: "error", path: "capabilities.delegation.agentIds", message: "Choose the agents this bot may delegate to." },
      { level: "error", path: "capabilities.delegation.scope", message: "Only an orchestrator routes to every bot a person may use." },
    ];
    fixture.config = defaultCapabilityConfig("hybrid");
    fixture.config.capabilities.delegation.scope = "accessible";
    flushSync(() => root.render(createElement(BotEditor, { botId: "clinic", overview, onChanged: () => {} })));
    await settle();
    expect(find("issues-capabilities.delegation.scope")!.textContent).toBe("Only an orchestrator routes to every bot a person may use.");
    expect(find("issues-capabilities.delegation.agentIds")).toBeNull();

    await click(radio("Only the bots listed"));
    expect(find("issues-capabilities.delegation.agentIds")!.textContent).toBe("Choose the agents this bot may delegate to.");
  });

  it("links an orchestrator to the Access Map when it can open, names it otherwise, and shows neither for another type", async () => {
    await mount("orchestrator");
    expect(find("open-access-map")!.tagName).toBe("P");
    expect(find("open-access-map")!.textContent).toBe("Choose who uses it on the Access Map");

    const open = vi.fn();
    await mount("orchestrator", open);
    await click(find("open-access-map"));
    expect(open).toHaveBeenCalledTimes(1);

    await mount("document");
    expect(find("open-access-map")).toBeNull();
    expect(radio("Every bot each person may use")).toBeUndefined();
  });
});

// V2 has no governed knowledge spaces (knowledge.ts): document knowledge (RAG) is never offered, nor started on.
describe("document knowledge in the Bot Builder", () => {
  it("shows a note instead of the RAG controls, and starts a type over with RAG off", async () => {
    fixture.config = defaultCapabilityConfig("custom");
    flushSync(() => root.render(createElement(BotEditor, { botId: "clinic", overview, onChanged: () => {} })));
    await settle();
    expect(find("cap-rag")).toBeNull();
    expect(find("rag-unavailable")!.textContent).toBe("Document knowledge (RAG) is not available in this version: there are no knowledge spaces to grant.");
    expect(find("rag-turn-off")).toBeNull();

    const type = host.querySelector<HTMLSelectElement>('select[aria-label="Bot type"]')!;
    type.value = "hybrid";
    flushSync(() => type.dispatchEvent(new Event("change", { bubbles: true })));
    await settle();
    await click([...host.querySelectorAll<HTMLElement>("button")].find((button) => button.textContent === "Start over from this type's defaults"));
    expect(find("rag-turn-off")).toBeNull();
    await click(find("save-draft"));
    const saved = (fixture.sent[0]!.body as { config: BotCapabilityConfig }).config;
    expect(saved.botType).toBe("hybrid");
    expect(saved.capabilities.rag.enabled).toBe(false);
    expect(saved.capabilities.sqlExecution.enabled).toBe(true);
  });

  it("leaves RAG out of a person's effective access and out of the publishing policy", async () => {
    const allowed = { allowed: true as const };
    const access: EffectiveAccess = {
      botId: "clinic", version: 1, person: "dana@clinic.test", invoke: allowed,
      capabilities: Object.fromEntries(CAPABILITY_TYPES.map(({ key }) => [key, allowed])) as EffectiveAccess["capabilities"],
      knowledgeSpaces: [{ id: "ks_1", name: "Policies", decision: allowed }], mappingSets: [], sqlObjects: [], tools: [], delegates: [], memoryScopes: [], runtimeTools: [],
    };
    flushSync(() => root.render(createElement(AccessView, { access })));
    expect(find("effective-access")!.textContent).toContain("Live SQL queries");
    expect(find("effective-access")!.textContent).not.toContain("Document knowledge");
    expect(find("effective-access")!.textContent).not.toContain("Policies");

    flushSync(() => root.render(createElement(BuilderPolicyTab, { policy: { revision: 1, modes: {}, canManage: true }, onSaved: () => {} })));
    const labels = [...host.querySelectorAll("select")].map((select) => select.getAttribute("aria-label"));
    expect(labels).toContain("Live SQL queries");
    expect(labels).not.toContain("Document knowledge (RAG)");
    expect(labels).toHaveLength(CAPABILITY_TYPES.length - 1);
  });
});
