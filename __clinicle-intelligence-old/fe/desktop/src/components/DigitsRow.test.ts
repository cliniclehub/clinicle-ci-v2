// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root | null = null;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); localStorage.clear(); });
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  host.remove();
  const { setDigits, setLocale } = await import("@/lib/i18n");
  setLocale("en");
  setDigits("latn");
  vi.resetModules();
  vi.doUnmock("@/lib/language-preference");
});

/** The row as Settings draws it while `language` is shown; `picked` is the digits this device saved. */
async function row(language: string, picked?: string) {
  vi.resetModules();
  if (picked) localStorage.setItem("omb-digits", picked);
  const setDigitsChoice = vi.fn();
  vi.doMock("@/lib/language-preference", async (original) => {
    const actual = await original<typeof import("@/lib/language-preference")>();
    setDigitsChoice.mockImplementation(actual.setDigitsChoice);
    return { ...actual, setDigitsChoice };
  });
  const { loadLocale } = await import("@/lib/i18n");
  await loadLocale(language);
  const { DigitsRow } = await import("./DigitsRow");
  root = createRoot(host);
  await act(async () => { root!.render(createElement(DigitsRow, { simple: true })); });
  return { setDigitsChoice, select: () => host.querySelector("select") };
}

describe("DigitsRow", () => {
  it("shows nothing outside Arabic, where the digits change nothing", async () => {
    await row("en", "arab");
    expect(host.innerHTML).toBe("");
    await act(async () => root?.unmount());
    await row("de");
    expect(host.innerHTML).toBe("");
  });

  it("in Arabic offers Western and Arabic-Indic digits, the saved one selected, and saves a change", async () => {
    const { setDigitsChoice, select } = await row("ar");
    expect(host.textContent).toContain("الأرقام");
    const options = [...select()!.querySelectorAll("option")].map((option) => [option.value, option.textContent]);
    expect(options).toEqual([["latn", "غربية (0 1 2 3)"], ["arab", "عربية مشرقية (٠ ١ ٢ ٣)"]]);
    expect(select()!.value).toBe("latn");
    expect(select()!.getAttribute("aria-label")).toBe("الأرقام المستخدمة في الأعداد والتواريخ والأوقات");
    await act(async () => {
      select()!.value = "arab";
      select()!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(setDigitsChoice).toHaveBeenCalledWith("arab");
    expect(localStorage.getItem("omb-digits")).toBe("arab");
    expect(select()!.value).toBe("arab");
  });

  it("starts on the pick this device saved", async () => {
    const { select } = await row("ar", "arab");
    expect(select()!.value).toBe("arab");
  });

  it("sits right after the language row on both pages that show it", () => {
    const pages = readFileSync("fe/desktop/src/components/settings/pages/AppPages.tsx", "utf8");
    const page = (name: string) => pages.slice(pages.indexOf(`export function ${name}(`), pages.indexOf("\nexport function", pages.indexOf(`export function ${name}(`) + 1));
    for (const name of ["AppPage", "GeneralPage"]) {
      expect(page(name), name).toMatch(/<LanguageRow simple \/>\s*<DigitsRow simple \/>/);
    }
    expect(pages.match(/<DigitsRow\b/g)).toHaveLength(2);
  });
});
