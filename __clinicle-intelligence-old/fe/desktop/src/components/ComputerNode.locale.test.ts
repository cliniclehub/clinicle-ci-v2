// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadLocale, setLocale, t } from "@/lib/i18n";
import type { MapComputer } from "../../../../be/ai/shared/map-computer";
import { ComputerNode } from "./ComputerNode";

const computer = { id: "c1", kind: "bot", name: "Atlas" } as MapComputer;
const node = (locale: string) => createElement(ComputerNode, { computer, bots: [], state: "off", x: 0, y: 0, locale });
let root: Root, host: HTMLDivElement;
beforeAll(async () => {
  await loadLocale("ar");
  setLocale("en");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterAll(() => { root.unmount(); host.remove(); setLocale("en"); });

it("shows the Arabic words after the language changes and its locale prop changes with it", () => {
  flushSync(() => root.render(node("en")));
  const english = host.querySelector("button")!.getAttribute("aria-label");
  setLocale("ar");
  flushSync(() => root.render(node("ar")));
  const arabic = host.querySelector("button")!.getAttribute("aria-label");
  expect(arabic).toBe(t("mapComputer.open", { name: t("mapComputer.botComputer", { name: "Atlas" }), state: t("mapComputer.state.off") }));
  expect(arabic).not.toBe(english);
});
