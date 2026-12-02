import { afterEach, expect, it, vi } from "vitest";

import { setDigits, setLocale } from "@/lib/i18n";
import { initialState, type Bot } from "@/state/store";
import { botRowProps } from "./Sidebar";

const bot: Bot = {
  id: "mausbot", threadId: "t", name: "Clinicle Intelligence", title: "", description: "", notifications: true, color: "chrome",
  unread: false, modelSelection: { instanceId: "fake", model: "m" }, messages: [],
};
const locale = () => botRowProps({ ...initialState, bots: [bot] }, vi.fn(), bot, { density: "comfortable", query: "", onMenu: vi.fn() }).locale;

afterEach(() => {
  setLocale("en");
  setDigits("latn");
});

it("redraws the memoised bot rows when Arabic's digits change, and not in another language", () => {
  setLocale("ar");
  const western = locale();
  setDigits("arab");
  expect(locale()).not.toBe(western);
  setLocale("en");
  const english = locale();
  setDigits("latn");
  expect(locale()).toBe(english);
});
