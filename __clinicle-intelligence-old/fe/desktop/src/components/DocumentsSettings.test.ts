// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConfigStatus } from "@/state/store";

const fixture = vi.hoisted(() => ({ config: null as ConfigStatus | null, api: vi.fn(), dispatch: vi.fn() }));
vi.mock("@/state/store", () => ({
  api: fixture.api,
  useStore: () => ({ state: { config: fixture.config }, dispatch: fixture.dispatch }),
}));
const { DocumentsSettings } = await import("./DocumentsSettings");

/** What the server sends for a default install (be/ai/server/documents-config.ts); the server module cannot load in the browser's test environment. */
const DOCUMENTS_DEFAULTS = {
  enabled: true, socket: "", sandboxSocket: "", outline: "required", retentionDays: 7, renderTimeoutMs: 120_000, maxFileBytes: 50 * 1024 * 1024,
  maxFilesPerTurn: 10, maxRendersPerFile: 2, maxDesignsPerTurn: 3, maxSlides: 20, maxSlideChars: 15_000, maxReviewImages: 4, maxReviewImagesPerTurn: 4,
  factCheckChars: 20_000, sandboxEnabled: true, sandboxTimeoutMs: 90_000, sandboxMemoryMb: 1024, sandboxMaxOutputs: 10,
  themes: {}, fonts: [], coverageLists: {}, words: {}, problemTexts: {}, messages: {}, toolText: {},
};

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
let container: HTMLElement;

async function mount(documents: Record<string, unknown> = {}) {
  fixture.config = { documents: { ...DOCUMENTS_DEFAULTS, socket: "/run/docs.sock", sandboxSocket: "/run/sandbox.sock", ready: true, sandboxReady: true, ...documents } } as unknown as ConfigStatus;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => { root!.render(createElement(DocumentsSettings)); });
}
const field = (label: string) => container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
async function type(label: string, value: string) {
  const input = field(label);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { input.blur(); input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
}
const click = (label: string) => act(async () => { container.querySelector<HTMLElement>(`[aria-label="${label}"]`)!.click(); });
const sent = () => fixture.api.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "PUT").map(([path, init]) => [path, JSON.parse(String((init as RequestInit).body))]);

beforeEach(() => { fixture.api.mockReset().mockResolvedValue({}); fixture.dispatch.mockReset(); });
afterEach(async () => { await act(async () => root?.unmount()); root = null; container.remove(); });

describe("DocumentsSettings", () => {
  it("says it is ready, and off when the switch is off", async () => {
    await mount();
    expect(container.querySelector('[role="status"]')?.textContent).toBe("Ready");
    await act(async () => root!.unmount());
    container.remove();
    await mount({ enabled: false, ready: false });
    expect(container.querySelector('[role="status"]')?.textContent).toBe("Off");
  });

  it("says when no service is set up", async () => {
    await mount({ socket: "", ready: false });
    expect(container.querySelector('[role="status"]')?.textContent).toContain("not set up");
  });

  it("saves the switch and a changed limit as a documents patch, and sends nothing for an unchanged one", async () => {
    await mount();
    await click("Documents");
    expect(sent()).toEqual([["/api/config", { documents: { enabled: false } }]]);
    await type("Files per reply", "7");
    await type("Renders per file", String(DOCUMENTS_DEFAULTS.maxRendersPerFile));
    expect(sent()[1]).toEqual(["/api/config", { documents: { maxFilesPerTurn: 7 } }]);
    expect(sent()).toHaveLength(2);
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "configStatus", config: {} });
  });

  it("saves the slide previews a reply may show in all", async () => {
    await mount();
    expect(field("Slide previews per reply").value).toBe("4");
    await type("Slide previews per reply", "8");
    expect(sent()).toEqual([["/api/config", { documents: { maxReviewImagesPerTurn: 8 } }]]);
  });

  it("saves how much of the conversation the fact check reads, and 0 to turn it off", async () => {
    await mount();
    expect(field("Fact check: characters read (0 = off)").value).toBe("20000");
    await type("Fact check: characters read (0 = off)", "0");
    expect(sent()).toEqual([["/api/config", { documents: { factCheckChars: 0 } }]]);
  });

  it("shows a time in seconds and a size in megabytes, and saves milliseconds and bytes", async () => {
    await mount();
    expect(field("Longest render (seconds)").value).toBe("120");
    expect(field("Largest file (MB)").value).toBe("50");
    await type("Longest render (seconds)", "90");
    await type("Largest file (MB)", "20");
    expect(sent().map(([, body]) => body)).toEqual([{ documents: { renderTimeoutMs: 90_000 } }, { documents: { maxFileBytes: 20 * 1024 * 1024 } }]);
  });

  it("clears an emptied field back to its default, and refuses a value out of range without sending it", async () => {
    await mount({ maxSlides: 30 });
    await type("Slides per deck", "");
    expect(sent()).toEqual([["/api/config", { documents: { maxSlides: null } }]]);
    await type("Slides per deck", "99");
    expect(sent()).toHaveLength(1);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Enter a number from 1 to 60.");
  });

  it("shows the server's refusal", async () => {
    fixture.api.mockRejectedValue(new Error("Disk is read-only"));
    await mount();
    await type("Files per reply", "3");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Disk is read-only");
  });

  it("saves the outline choice", async () => {
    await mount();
    const select = container.querySelector<HTMLSelectElement>('select[aria-label="Outline before slides"]')!;
    await act(async () => { select.value = "offered"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(sent()).toEqual([["/api/config", { documents: { outline: "offered" } }]]);
  });

  it("shows the administrator's retention ceiling and a sandbox the administrator turned off", async () => {
    await mount({ adminRetentionDays: 3, adminSandboxOff: true, sandboxReady: false });
    expect(container.textContent).toContain("Your administrator limits this to 3 days.");
    expect(container.textContent).toContain("Your administrator turned the code sandbox off.");
    expect(container.querySelector('[role="switch"][aria-label="Code sandbox"]')).not.toBeNull();
  });

  it("lists the settings that are kept in config.json", async () => {
    await mount({ messages: { a: "x" }, toolText: { run_python: "y" } });
    expect(container.textContent).toContain("Set in config.json: messages, toolText");
    await act(async () => root!.unmount());
    container.remove();
    await mount();
    expect(container.textContent).not.toContain("Set in config.json");
  });
});
