// @vitest-environment happy-dom
// The real sign-in pages, not a copy of their wiring: the page itself follows the stored language, with no switch on it.
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { LANGUAGE_KEY } from "@/lib/language-preference";
import ar from "@/locales/ar.json";
import en from "@/locales/en.json";

vi.mock("../components/DesktopWorkspaceSwitcher", () => ({ DesktopWorkspaceSwitcher: () => null }));

const { BrowserSignInPage } = await import("./BrowserSignInPage");
const { PairPage } = await import("./PairPage");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  // The environment and session reads never answer: the page stays on its first screen.
  vi.stubGlobal("fetch", () => new Promise(() => {}));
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

it.each([
  ["PairPage", () => createElement(PairPage, { initialCode: null })],
  ["BrowserSignInPage", () => createElement(BrowserSignInPage, { credential: `omb_pair_${"c".repeat(43)}`, owner: "ada@example.test" })],
] as [string, () => ReactElement][])("%s has no language switch and turns to Arabic right to left when the browser stored ar", async (_name, page) => {
  localStorage.setItem(LANGUAGE_KEY, "ar");
  act(() => root.render(page()));
  expect(host.querySelector("[data-language-switch], [role=switch]")).toBeNull();
  await vi.waitFor(() => expect(document.documentElement.dir).toBe("rtl"));
  expect(document.documentElement.lang).toBe("ar");
  await vi.waitFor(() => expect(host.textContent).toContain(ar["pair.secureSignIn"]));
  expect(host.querySelector("[data-language-switch], [role=switch]")).toBeNull();
});

it.each([
  ["PairPage", () => createElement(PairPage, { initialCode: null })],
  ["BrowserSignInPage", () => createElement(BrowserSignInPage, { credential: `omb_pair_${"c".repeat(43)}`, owner: "ada@example.test" })],
] as [string, () => ReactElement][])("%s stays in English left to right with nothing stored", async (_name, page) => {
  act(() => root.render(page()));
  expect(host.querySelector("[data-language-switch], [role=switch]")).toBeNull();
  expect(document.documentElement.dir).toBe("ltr");
  expect(host.textContent).toContain(en["pair.secureSignIn"]);
});
