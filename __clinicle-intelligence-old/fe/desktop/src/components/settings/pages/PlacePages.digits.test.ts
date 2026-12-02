import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("../../EnginesSettings", () => ({ EnginesSettings: () => null }));

import { setDigits, setLocale } from "@/lib/i18n";
import { SettingsShellContext, type SettingsShell } from "../settings-shell";
import { AiPage } from "./PlacePages";

afterEach(() => {
  setLocale("en");
  setDigits("latn");
});

it("counts Other services in the digits shown", () => {
  setLocale("ar");
  setDigits("arab");
  const shell = { ctx: { advanced: false }, anchor: null, go: vi.fn() } as unknown as SettingsShell;
  const html = renderToStaticMarkup(createElement(SettingsShellContext.Provider, { value: shell }, createElement(AiPage)));
  expect(html).toContain("الخدمات الأخرى");
  expect(html).toContain("٥");
  expect(html).not.toMatch(/>5</);
});
