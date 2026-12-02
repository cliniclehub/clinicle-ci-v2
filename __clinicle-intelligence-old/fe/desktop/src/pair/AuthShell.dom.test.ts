// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { effectiveLanguage, LANGUAGE_KEY, setLanguageChoice, useLanguageChoice, usePageLanguage } from "@/lib/language-preference";
import ar from "@/locales/ar.json";
import en from "@/locales/en.json";
import { AuthShell } from "./AuthShell";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

/** A signed-out page's own language: what PairPage and BrowserSignInPage do with the choice. */
function Page() {
  usePageLanguage(effectiveLanguage(useLanguageChoice(), undefined));
  return createElement(AuthShell, { corner: createElement("button", { type: "button", "data-corner": "" }, "Servers"), children: createElement("input", { "data-first-field": "", "aria-label": "Email" }) });
}

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  // No StoreProvider anywhere: the signed-out page has no store.
  act(() => root.render(createElement(Page)));
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  localStorage.removeItem(LANGUAGE_KEY);
  setLocale("en");
  vi.unstubAllGlobals();
});

it("has no language switch: the first controls are the server switcher, then the sign-in field", () => {
  expect(host.querySelector("[data-language-switch], [role=switch]")).toBeNull();
  const focusable = Array.from(host.querySelectorAll("button, input")).map((node) => node.getAttribute("data-corner") !== null ? "corner" : node.hasAttribute("data-first-field") ? "field" : "other");
  expect(focusable).toEqual(["corner", "field"]);
});

it("follows the language the browser stored: Arabic and right to left once \"omb-language\" is ar, still with no switch", async () => {
  expect(host.textContent).toContain(en["pair.hero.headlineAccent"]);
  await act(async () => setLanguageChoice("ar"));
  expect(localStorage.getItem(LANGUAGE_KEY)).toBe("ar");
  await vi.waitFor(() => expect(document.documentElement.dir).toBe("rtl"));
  expect(document.documentElement.lang).toBe("ar");
  expect(host.textContent).toContain(ar["pair.hero.headlineAccent"]);
  expect(host.querySelector("[data-language-switch], [role=switch]")).toBeNull();
});
