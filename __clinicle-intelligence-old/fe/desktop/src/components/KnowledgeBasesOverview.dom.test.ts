// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { KnowledgeBaseSummary } from "../../../../be/ai/shared/knowledge-base";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), api: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, api: fixture.api, useStore: () => ({ state: original.initialState, dispatch: fixture.dispatch }) };
});

import { KnowledgeBasesOverview } from "./KnowledgeBasesOverview";

const row = (botId: string, name: string, section: string, extra: Partial<KnowledgeBaseSummary> = {}): KnowledgeBaseSummary =>
  ({ botId, name, section, enabled: true, canEdit: true, canSwitch: true, documents: 2, passages: 9, ...extra });

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === "/api/knowledge-bases") return { knowledgeBases: [
      row("triage", "Triage", "Clinic"), row("front", "Front desk", "", { documents: 1 }), row("billing", "Billing", "Finance", { enabled: false, documents: 0 }),
      row("audit", "Auditor", "Finance", { canSwitch: false }),
    ] };
    const { enabled } = JSON.parse(String(init!.body)) as { enabled: boolean };
    return { enabled, canEdit: true, canAsk: true, canSwitch: true, documents: [] };
  });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
});

describe("Settings, Knowledge Bases", () => {
  it("lists every agent's Knowledge Base by department, General first, switches one, and opens one", async () => {
    await act(async () => { root.render(createElement(KnowledgeBasesOverview)); });
    await vi.waitFor(() => expect(host.querySelectorAll("[data-knowledge-base]")).toHaveLength(4));
    expect([...host.querySelectorAll("[data-settings-block]")].map((block) => block.getAttribute("data-settings-block")))
      .toEqual(["knowledge-general", "knowledge-Clinic", "knowledge-Finance"]);
    const line = (id: string) => host.querySelector(`[data-knowledge-base="${id}"] p`)?.textContent;
    expect([line("front"), line("triage"), line("billing")]).toEqual(["1 file", "2 files", "Off · No files"]);
    expect(host.querySelector('[data-knowledge-base="audit"] [role=switch]')).toBeNull();

    const triage = host.querySelector<HTMLButtonElement>('[aria-label="Use the Knowledge Base of Triage"]')!;
    await act(async () => { triage.click(); });
    expect(fixture.api).toHaveBeenLastCalledWith("/api/bots/triage/knowledge/enabled", { method: "PUT", body: JSON.stringify({ enabled: false }) });
    expect(triage.getAttribute("aria-checked")).toBe("false");
    expect(line("triage")).toBe("Off · No files");

    await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="Open the Knowledge Base of Billing"]')!.click(); });
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleSettings", botId: "billing", open: true, section: "knowledge" });
  });
});
