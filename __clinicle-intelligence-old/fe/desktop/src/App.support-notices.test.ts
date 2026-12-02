// @vitest-environment happy-dom
// The support notice sits at the top of the main pane (the column beside the sidebar), above whichever view is open,
// never above the whole shell: the sidebar keeps its full height.
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { initialState, type AppState, type Bot } from "./state/store";
import { seedViewer } from "./lib/viewer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let state: AppState;
vi.mock("./state/store", async (original) => ({
  ...await original<typeof import("./state/store")>(),
  StoreProvider: ({ children }: { children: ReactNode }) => children,
  useStore: () => ({ state, dispatch: () => {}, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} }),
}));
vi.mock("./lib/analytics", () => ({ initAnalytics: () => {}, track: () => {}, emailGateDone: () => true }));
const { default: App } = await import("./App");

afterEach(() => { vi.unstubAllGlobals(); });

it("shows the notice inside the main pane, above the open chat, and not over the sidebar", async () => {
  const notices = [{ id: "sn_1", at: 1_763_500_000_000, action: "password-reset", actorEmail: "sara@clinicle.example",
    target: { id: "u_a", email: "admin@allure-clinics.example", name: "Adam Admin" }, reason: "Locked out, verified by phone" }];
  vi.stubGlobal("fetch", (path: string) => (path === "/api/clinic/support-notices"
    ? Promise.resolve({ ok: true, status: 200, statusText: "OK", headers: new Headers(), json: async () => ({ notices }) })
    : new Promise(() => {})));
  seedViewer({
    kind: "session", id: "s", label: "", scopes: ["admin", "client"], expiresAt: 0,
    person: { id: "u_owner", email: "owner@allure-clinics.example", name: "Olivia", role: "owner", heads: [], departments: [] },
    clinic: { shared: true, approvalDefault: "ask", approvalCeiling: "auto", ownerSet: true },
  } as never);
  const bot = { id: "pepper", threadId: "main", name: "Pepper", title: "", description: "", color: "green", tasks: [],
    modelSelection: { instanceId: "claude", model: "claude-sonnet-5" }, messages: [],
  } as unknown as Bot;
  state = { ...initialState, connected: true, hydrated: true, bots: [bot], selectedId: bot.id,
    instances: [{ instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", models: { default: "claude-sonnet-5", options: [{ id: "claude-sonnet-5", label: "Sonnet" }] }, snapshot: { state: "available", authenticated: true } }],
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(createElement(App)); });
    await act(async () => {});
    const pane = container.querySelector("[data-main-pane]")!;
    const card = container.querySelector("[data-support-notices]")!;
    expect(card).not.toBeNull();
    expect(pane.contains(card)).toBe(true);
    // The card comes first in the pane, then the chat.
    const chat = container.querySelector("[data-chathead-identity]")!;
    expect(pane.contains(chat)).toBe(true);
    expect(card.compareDocumentPosition(chat) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The sidebar is not in the pane, and nothing of the notice sits before the sidebar.
    const sidebar = container.querySelector("[data-sidebar]")!;
    expect(sidebar).not.toBeNull();
    expect(pane.contains(sidebar)).toBe(false);
    expect(sidebar.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});
