// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: { ...original.initialState, config: { features: { sharedComputers: true } } }, dispatch: vi.fn() }) };
});

const { loadLocale, setLocale, t } = await import("@/lib/i18n");
const { default: ar } = await import("@/locales/ar.json");
const { ComputerSharingSettings } = await import("./ComputerSharingSettings");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const waiting = { enabled: true, connected: false, paused: false, folders: [], terminal: false, computer: false };

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  (window as { ogb?: unknown }).ogb = {
    computerSharing: { state: vi.fn(async () => waiting), activity: vi.fn(async () => []), chooseFolder: vi.fn(), save: vi.fn(), revoke: vi.fn() },
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  delete (window as { ogb?: unknown }).ogb;
  vi.restoreAllMocks();
  setLocale("en");
});

async function mount() {
  await act(async () => root.render(createElement(ComputerSharingSettings, { workspace: { id: "acme", name: "Acme", origin: "https://acme.example.com" }, onClose: () => {} })));
  await act(async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
}

describe("another installation's computer access", () => {
  it("says it is waiting, and what its bots may use, from the language pack", async () => {
    await mount();
    expect(host.querySelector("[role=status]")?.textContent).toBe(t("computerSharing.waiting"));
    expect(host.textContent).toContain(t("computerSharing.otherIntro"));
  });

  it("says both in Arabic under Arabic", async () => {
    await loadLocale("ar");
    const arabic = ar as Record<string, string>;
    for (const key of ["computerSharing.waiting", "computerSharing.otherIntro"]) expect(arabic[key], key).toMatch(/[؀-ۿ]/);
    await mount();
    expect(host.querySelector("[role=status]")?.textContent).toBe(arabic["computerSharing.waiting"]);
    expect(host.textContent).toContain(arabic["computerSharing.otherIntro"]);
  });
});
