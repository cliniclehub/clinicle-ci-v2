// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, beforeAll, expect, it } from "vitest";
import { formatLocale, loadLocale, setDigits, setLocale, t } from "@/lib/i18n";
import { ChatMarkdown, clearChatMarkdownCache } from "./ChatMarkdown";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ChatMarkdown is memo(component, compare): the compare is what decides whether a language change redraws it.
const compare = (ChatMarkdown as unknown as { compare: (previous: object, next: object) => boolean }).compare;

beforeAll(async () => {
  await loadLocale("ar");
  setLocale("en");
});
afterAll(() => {
  setDigits("latn");
  setLocale("en");
});

it("redraws when only the language differs, because its code blocks and tables show translated buttons", () => {
  expect(compare({ text: "a", locale: "en" }, { text: "a", locale: "ar" })).toBe(false);
  expect(compare({ text: "a", locale: "ar" }, { text: "a", locale: "ar" })).toBe(true);
  expect(compare({ text: "a" }, { text: "a" }), "a caller that passes no language is still memoised").toBe(true);
});

it("a finished message's code block and table buttons speak the new language once it redraws, not its kept English drawing", async () => {
  const text = "Here:\n\n```ts\nconst a = 1;\n```\n\n| a | b |\n| - | - |\n| 1 | 2 |\n";
  const labels = (host: HTMLElement) => Array.from(host.querySelectorAll("button"), (button) => button.getAttribute("aria-label") ?? button.textContent);
  const mount = async (locale: string) => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(createElement(ChatMarkdown, { text, locale })));
    return { host, root };
  };
  clearChatMarkdownCache();
  const { host, root } = await mount("en");
  const english = labels(host);
  expect(english).toContain(t("code.copyTitle"));
  setLocale("ar");
  await act(async () => root.render(createElement(ChatMarkdown, { text, locale: "ar" })));
  const fresh = await mount("ar");
  const arabic = labels(fresh.host);
  expect(arabic).toContain(t("code.copyTitle"));
  expect(arabic).not.toEqual(english);
  expect(labels(host), "the same buttons a fresh Arabic drawing shows").toEqual(arabic);
  await act(async () => {
    root.unmount();
    fresh.root.unmount();
  });
  document.body.innerHTML = "";
});

it("a finished message's table count shows the newly picked digits once it redraws, not its kept drawing", async () => {
  const rows = Array.from({ length: 12 }, (_, index) => `| ${index} | x |`).join("\n");
  const text = `| a | b |\n| - | - |\n${rows}\n`;
  const mount = async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(createElement(ChatMarkdown, { text, locale: formatLocale() })));
    return { host, root };
  };
  clearChatMarkdownCache();
  setLocale("ar");
  setDigits("latn");
  const { host, root } = await mount();
  expect(host.textContent).toContain("12");
  setDigits("arab");
  await act(async () => root.render(createElement(ChatMarkdown, { text, locale: formatLocale() })));
  const fresh = await mount();
  expect(fresh.host.textContent).toContain("\u0661\u0662");
  expect(host.textContent, "the same text a fresh drawing with Arabic-Indic digits shows").toBe(fresh.host.textContent);
  await act(async () => {
    root.unmount();
    fresh.root.unmount();
  });
  document.body.innerHTML = "";
  setDigits("latn");
  setLocale("en");
});
