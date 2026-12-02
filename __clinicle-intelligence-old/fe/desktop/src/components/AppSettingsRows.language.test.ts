// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { LANGUAGE_KEY } from "@/lib/language-preference";
import { StoreContext } from "@/state/store";
import { LanguageRow } from "./AppSettingsRows";
import { SettingsLook } from "./SettingsPrimitives";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

function render() {
  const value = { state: { config: undefined }, dispatch: vi.fn() } as never;
  act(() => root.render(createElement(SettingsLook.Provider, { value: true },
    createElement(StoreContext.Provider, { value }, createElement(LanguageRow, { simple: true })))));
}

const select = () => host.querySelector<HTMLSelectElement>("[data-settings-select] select")!;
const choose = (value: string) => act(() => {
  select().value = value;
  select().dispatchEvent(new Event("change", { bubbles: true }));
});

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  localStorage.removeItem(LANGUAGE_KEY);
  setLocale("en");
  vi.unstubAllGlobals();
});

describe("Settings' Language row is the list alone", () => {
  it("17. holds the list as the only control, with no E/ع switch and no Settings switch", () => {
    render();
    const control = host.querySelector("[data-settings-control]")!;
    const children = Array.from(control.children);
    expect(children).toHaveLength(1);
    expect(children[0]!.hasAttribute("data-settings-select")).toBe(true);
    expect(host.querySelector("[data-language-switch], [role=switch]")).toBeNull();
    expect(host.querySelector("[data-switch]")).toBeNull();
  });

  it("18. the list still changes the language, and Follow system follows the system's", () => {
    render();
    expect(select().value).toBe("");
    choose("ar");
    expect(select().value).toBe("ar");
    expect(localStorage.getItem(LANGUAGE_KEY)).toBe("ar");
    choose("fr");
    expect(select().value).toBe("fr");
    vi.stubGlobal("navigator", { language: "ar-EG" });
    choose("");
    expect(select().value).toBe("");
    expect(localStorage.getItem(LANGUAGE_KEY)).toBe("");
  });
});
