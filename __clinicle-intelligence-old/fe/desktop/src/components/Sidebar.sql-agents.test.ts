// @vitest-environment happy-dom
// A published SQL agent the person may ask gets a Database row under Bots (PR #39's reader panel), in addition to the
// bot's own chat row: listing it as a SQL agent never hides the chat.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SqlAgentSummary } from "../../../../be/ai/shared/agent-platform";
import type { AppState, Bot, InstanceInfo, Task } from "@/state/store";

vi.mock("@/lib/interface-mode", async (original) => ({
  ...await original<typeof import("@/lib/interface-mode")>(),
  useAdvancedMode: () => true,
}));
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false } }, ready: true }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/cloud-guest", () => ({ useCanWriteIn: () => true }));

const { Sidebar } = await import("./Sidebar");
const { BotEditorStore, initialState } = await import("@/state/store");
const { setLocale, t } = await import("@/lib/i18n");

const thread = (threadId: string, title: string): Task =>
  ({ threadId, title, createdAt: 1, updatedAt: 1, busy: false, activity: "idle", modelSelection: { instanceId: "test", model: "m" }, approvalMode: "ask" });
const profile = (id: string, name: string): Bot => ({
  id, threadId: `${id}-1`, name, title: "", description: "", color: "green", notifications: true, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: "test", model: "m" }, tasks: [thread(`${id}-1`, `${name} chat`)],
});
const DELIVERIES: SqlAgentSummary = { id: "deliveries", name: "Delivery SQL Agent", description: "Answers from approved views." };

let state: AppState;
const dispatch = vi.fn();
let root: Root;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
async function draw(sqlAgents: SqlAgentSummary[], selectedSqlAgentId?: string) {
  const value = { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  flushSync(() => root.render(createElement(BotEditorStore, {
    value, children: createElement(Sidebar, { open: true, onClose: () => {}, sqlAgents, selectedSqlAgentId }),
  })));
  await settle();
}
const sqlRow = (id: string) => document.querySelector<HTMLButtonElement>(`[data-sidebar-sql-agent="${id}"]`);
const chatRow = (id: string) => document.querySelector<HTMLElement>(`[data-sidebar-bot-row="${id}"]`);
async function search(text: string) {
  const input = document.querySelector<HTMLInputElement>(`input[placeholder="${t("sidebar.search")}"]`)!;
  flushSync(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();
}

beforeAll(() => {
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  setLocale("en");
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
beforeEach(async () => {
  dispatch.mockReset();
  state = {
    ...initialState, connected: true, selectedId: "deliveries", activeView: "chat",
    bots: [profile("deliveries", "Delivery SQL Agent"), profile("scout", "Scout")],
    instances: [{ instanceId: "test", driverKind: "codex", displayName: "Test", snapshot: { state: "available" } } as InstanceInfo],
  };
  await draw([]);
  await search("");
});
afterAll(() => {
  root.unmount();
  vi.unstubAllGlobals();
  setLocale("en");
});

describe("SQL agent rows in the sidebar", () => {
  it("draws none when no SQL agent is listed", () => {
    expect(document.querySelector("[data-sidebar-sql-agent]")).toBeNull();
    expect(chatRow("deliveries")).not.toBeNull();
  });

  it("adds a Database row under Bots and keeps the bot's own chat row", async () => {
    await draw([DELIVERIES]);
    const row = sqlRow("deliveries")!;
    expect(row).not.toBeNull();
    expect(row.textContent).toContain("Delivery SQL Agent");
    expect(row.textContent).toContain(t("sqlAgent.readOnly"));
    expect(chatRow("deliveries")).not.toBeNull();
    expect(chatRow("scout")).not.toBeNull();
    expect(row.closest("[data-sidebar-section-id]")).toBe(chatRow("deliveries")!.closest("[data-sidebar-section-id]"));
  });

  it("opens the SQL agent's question screen, and marks only that row while it shows", async () => {
    await draw([DELIVERIES]);
    flushSync(() => sqlRow("deliveries")!.click());
    expect(dispatch).toHaveBeenCalledWith({ type: "showSqlAgent", id: "deliveries" });
    state = { ...state, activeView: "sql-agent", selectedSqlAgentId: "deliveries" };
    await draw([DELIVERIES], "deliveries");
    expect(sqlRow("deliveries")!.getAttribute("aria-current")).toBe("page");
    expect(chatRow("deliveries")!.getAttribute("aria-current")).toBeNull();
  });

  it("is found by the sidebar search by its name, beside the chat row", async () => {
    await draw([DELIVERIES]);
    await search("delivery");
    expect(sqlRow("deliveries")).not.toBeNull();
    expect(chatRow("deliveries")).not.toBeNull();
    await search("scout");
    expect(sqlRow("deliveries")).toBeNull();
    expect(chatRow("scout")).not.toBeNull();
  });

  it("shows the Bots section for a SQL agent even when every bot is in a department", async () => {
    state = { ...state, bots: state.bots.map((bot) => ({ ...bot, section: "Pharmacy" })), sections: ["Pharmacy"] };
    await draw([DELIVERIES]);
    expect(sqlRow("deliveries")).not.toBeNull();
    expect(chatRow("deliveries")).not.toBeNull();
  });
});
