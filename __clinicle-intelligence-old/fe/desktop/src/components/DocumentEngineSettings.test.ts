// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { DocumentEngineSettings } from "./DocumentEngineSettings";
import { SettingsLook } from "./SettingsPrimitives";

const fixture = vi.hoisted(() => ({
  config: undefined as Record<string, unknown> | undefined,
  api: vi.fn(),
  dispatch: vi.fn(),
}));
vi.mock("@/state/store", () => ({
  api: fixture.api,
  useStore: () => ({ state: { config: fixture.config }, dispatch: fixture.dispatch }),
}));

let host: HTMLDivElement;
let root: Root;
const render = () => flushSync(() => root.render(createElement(SettingsLook.Provider, { value: true }, createElement(DocumentEngineSettings))));
const radio = (label: string) => host.querySelector<HTMLInputElement>(`input[type="radio"][aria-label="${label}"]`)!;
const typescript = () => radio("TypeScript (built in)");
const python = () => radio("Python (Docling)");
const status = () => host.querySelector('[data-testid="document-engine-status"]')?.textContent;
const reason = () => host.querySelector("[data-settings-reason]")?.textContent ?? null;

beforeEach(() => {
  vi.clearAllMocks();
  setLocale("en");
  fixture.dispatch.mockImplementation((action: { type: string; config?: Record<string, unknown> }) => {
    if (action.type === "configStatus") fixture.config = action.config;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

describe("the document reader setting", () => {
  it("is not shown by a server that does not report the engine", () => {
    fixture.config = { features: { skillAuthoring: true } };
    render();
    expect(host.textContent).toBe("");
  });

  it("offers both engines with what each reads, and saves the Python choice as features.documentEngine", async () => {
    fixture.config = { features: { documentEngine: "typescript", documentEngineStatus: "ready" } };
    const saved = { features: { documentEngine: "python", documentEngineStatus: "on" } };
    fixture.api.mockResolvedValue(saved);
    render();
    expect(host.querySelector('[role="radiogroup"]')?.getAttribute("aria-label")).toBe("Document reader");
    expect(host.textContent).toContain("with OCR for scans and images in Arabic and English");
    expect(host.textContent).toContain("reads files with Docling");
    expect([typescript().checked, python().checked, python().disabled]).toEqual([true, false, false]);
    expect(status()).toBe("The Python app is ready.");
    expect(reason()).toBeNull();

    flushSync(() => python().click());
    await vi.waitFor(() => expect(fixture.dispatch).toHaveBeenCalledWith({ type: "configStatus", config: saved }));
    expect(fixture.api).toHaveBeenCalledExactlyOnceWith("/api/config", {
      method: "PATCH",
      body: JSON.stringify({ features: { documentEngine: "python" } }),
    });
    render();
    expect([typescript().checked, python().checked]).toEqual([false, true]);
    expect(status()).toBe("The Python app reads the documents.");
  });

  it("disables Python with the reason while the app is off, keeping a saved Python choice visible", () => {
    fixture.config = { features: { documentEngine: "typescript", documentEngineStatus: "app-off" } };
    render();
    expect(python().disabled).toBe(true);
    expect(reason()).toBe("Not available: the Python app is not running here.");
    expect(status()).toBe("The Python app is off: this server reads the documents.");

    fixture.config = { features: { documentEngine: "python", documentEngineStatus: "app-off" } };
    render();
    expect([python().checked, python().disabled, typescript().disabled]).toEqual([true, true, false]);
  });

  it("disables Python when the app runs without Docling", () => {
    fixture.config = { features: { documentEngine: "typescript", documentEngineStatus: "no-docling" } };
    render();
    expect(python().disabled).toBe(true);
    expect(reason()).toBe("Not available: Docling and its models are not installed in the Python app.");
    expect(status()).toBe("The Python app runs without Docling: this server reads the documents.");
  });

  it("shows a refusal from the server and keeps the choice as it was", async () => {
    fixture.config = { features: { documentEngine: "python", documentEngineStatus: "on" } };
    fixture.api.mockRejectedValue(new Error("forbidden"));
    render();
    flushSync(() => typescript().click());
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toBe("forbidden"));
    expect(fixture.api).toHaveBeenCalledExactlyOnceWith("/api/config", {
      method: "PATCH",
      body: JSON.stringify({ features: { documentEngine: "typescript" } }),
    });
    expect([typescript().checked, python().checked]).toEqual([false, true]);
  });

  it("reads in Arabic", () => {
    setLocale("ar");
    fixture.config = { features: { documentEngine: "typescript", documentEngineStatus: "app-off" } };
    render();
    expect(host.querySelector('input[type="radio"][aria-label="Python (Docling)"]')).not.toBeNull();
    expect(status()).toBe("تطبيق Python متوقف: يقرأ هذا الخادم المستندات.");
    expect(reason()).toBe("غير متاح: تطبيق Python لا يعمل هنا.");
  });
});
