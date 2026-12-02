// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Bot } from "@/state/store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({ admin: true as boolean | null }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.admin }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: { ...original.initialState, config: { dataRoom: { configured: true } } }, dispatch: vi.fn() }) };
});

const { KnowledgeSourcesCard } = await import("./KnowledgeSourcesCard");

const bot = { id: "bot-1", name: "Scout" } as Bot;
let host: HTMLElement;

function show(patch = vi.fn()) {
  host = document.createElement("div");
  document.body.append(host);
  act(() => createRoot(host).render(createElement(KnowledgeSourcesCard, { bot, patch })));
  return patch;
}
afterEach(() => host.remove());

describe("KnowledgeSourcesCard", () => {
  it("is hidden for anyone who is not an admin", () => {
    fixture.admin = false;
    show();
    expect(host.querySelector("[data-testid=access-knowledge-sources]")).toBeNull();
  });

  it("lets an admin grant the Google Drive Data Room", () => {
    fixture.admin = true;
    const patch = show();
    act(() => host.querySelector<HTMLElement>("[role=switch]")!.click());
    expect(patch).toHaveBeenCalledWith({ knowledgeSources: ["drive"] });
  });
});
