// @vitest-environment happy-dom
// E3 (E-K10): on a clinic server the Data tab belongs to one bot AND one conversation. Every request it makes names the
// conversation (`?threadId=`), it reads that conversation's sheet only, and the server's refusal is shown in its own words.
// Off a clinic server nothing changes.
import { createElement } from "react";
import { EditorView } from "codemirror";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DataCard, DataSheet } from "../../../../../be/ai/shared/data-surface";
import type { Bot } from "@/state/store";
import { dataKey } from "@/lib/data-scope";
import { seedViewer } from "@/lib/viewer";
import { setLocale } from "@/lib/i18n";

const fixture = vi.hoisted(() => ({
  sheets: {} as Record<string, DataSheet>,
  dispatch: vi.fn(),
  api: vi.fn(),
}));
vi.mock("@/state/store", () => ({
  api: fixture.api,
  useStore: () => ({ state: { dataSheets: fixture.sheets, dataTables: {}, connected: true }, dispatch: fixture.dispatch }),
}));
vi.mock("../ChatMarkdown", () => ({ ChatMarkdown: ({ text }: { text: string }) => createElement("div", null, text) }));
import { DataPanel, LIVE_RUN_DELAY_MS } from "./DataPanel";

const bot = { id: "pepper", threadId: "thread-1", name: "Pepper" } as Bot;
const now = "2026-11-18T10:00:00.000Z";
const card = (id: string): DataCard => ({ id, kind: "table", title: id, status: "ready", by: "bot", createdAt: now, updatedAt: now, sql: "select 1", result: `q_${id}`, columns: [{ name: "n", type: "BIGINT" }], rowCount: 1 });
const sheet = (cards: DataCard[], threadId?: string): DataSheet => ({ version: 1, botId: bot.id, ...(threadId ? { threadId } : {}), cards, sources: [], updatedAt: now });
const ada = { id: "u_ada", email: "ada@clinic.example", name: "Ada", role: "staff" as const, heads: [], departments: ["Billing"] };
const clinicSession = { kind: "session" as const, id: "s1", label: "Ada", email: ada.email, scopes: ["client"], expiresAt: 9, person: ada, clinic: { shared: true, approvalDefault: "ask" as const, approvalCeiling: "auto" as const } };

let host: HTMLDivElement;
let root: Root;
const settle = async () => { for (let turn = 0; turn < 8; turn++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const render = () => flushSync(() => root.render(createElement(DataPanel, { bot })));
const loads = () => fixture.dispatch.mock.calls.map(([action]) => action).filter((action) => action.type === "loadDataSheet");

beforeEach(() => {
  setLocale("en");
  vi.clearAllMocks();
  fixture.sheets = {};
  fixture.api.mockReset().mockResolvedValue({ card: { id: "made" } });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get() { return 360; } });
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get() { return 800; } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  flushSync(() => root.unmount());
  host.remove();
  await settle();
  vi.unstubAllGlobals();
});

describe("the Data tab on a clinic server", () => {
  it("loads the open conversation's own sheet and shows only that one", async () => {
    seedViewer(clinicSession);
    fixture.sheets[dataKey("pepper", "thread-1")] = sheet([card("mine")], "thread-1");
    fixture.sheets[dataKey("pepper", "thread-2")] = sheet([card("someone-elses")], "thread-2");
    fixture.sheets.pepper = sheet([card("the-bots-own")]);
    render();
    await settle();
    expect(loads()).toEqual([{ type: "loadDataSheet", botId: "pepper", threadId: "thread-1", onError: expect.any(Function) }]);
    expect(host.textContent).toContain("mine");
    expect(host.textContent).not.toContain("someone-elses");
    expect(host.textContent).not.toContain("the-bots-own");
  });

  it("names the conversation in a run", async () => {
    seedViewer(clinicSession);
    fixture.sheets[dataKey("pepper", "thread-1")] = sheet([card("mine")], "thread-1");
    render();
    await settle();
    const view = EditorView.findFromDOM(host.querySelector<HTMLElement>('[role="textbox"][aria-label="SQL"]')!)!;
    flushSync(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "select 2" } }));
    await new Promise((resolve) => setTimeout(resolve, LIVE_RUN_DELAY_MS + 10));
    await settle();
    expect(fixture.api.mock.calls.map(([path]) => path)).toContain("/api/bots/pepper/data/run?threadId=thread-1");
  });

  it("says what the server says when it refuses, with no 'could not load' in front", async () => {
    seedViewer(clinicSession);
    render();
    await settle();
    const onError = loads()[0].onError as (message: string, refused?: boolean) => void;
    flushSync(() => onError("Pepper's clinic data stays in Billing. Only people in Billing can use it.", true));
    expect(host.querySelector('[data-testid="data-load-error"]')!.textContent).toBe("Pepper's clinic data stays in Billing. Only people in Billing can use it.");
    flushSync(() => onError("Network down"));
    expect(host.querySelector('[data-testid="data-load-error"]')!.textContent).toContain("Network down");
    expect(host.querySelector('[data-testid="data-load-error"]')!.textContent).not.toBe("Network down");
  });
});

describe("the Data tab elsewhere", () => {
  it("keeps showing the bot's one sheet (a server off clinic mode ignores the conversation it is told)", async () => {
    seedViewer({ kind: "session", id: "s2", label: "", scopes: ["admin"], expiresAt: 9, email: "o@x.example" } as never);
    fixture.sheets.pepper = sheet([card("the-bots-own")]);
    render();
    await settle();
    expect(host.textContent).toContain("the-bots-own");
  });

  it("names the conversation for a paired desktop too, whose viewer is not a clinic account", async () => {
    seedViewer({ kind: "loopback", trust: "owner" } as never);
    render();
    await settle();
    expect(loads()).toEqual([{ type: "loadDataSheet", botId: "pepper", threadId: "thread-1", onError: expect.any(Function) }]);
  });
});
