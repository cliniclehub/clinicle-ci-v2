// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setDigits, setLocale } from "@/lib/i18n";

const server = vi.hoisted(() => ({ answer: { entries: [] as unknown[], total: 0, retentionDays: 90 } }));
vi.mock("@/state/store", async (importOriginal) => ({ ...await importOriginal<typeof import("@/state/store")>(), api: vi.fn(async () => server.answer) }));

import { ActivitySection } from "./ActivitySection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.useRealTimers();
  setLocale("en");
  setDigits("latn");
});

it("writes the days kept and how many entries it shows of how many in the digits shown", async () => {
  setLocale("ar");
  setDigits("arab");
  const entry = { type: "admin", at: "2026-09-21T09:00:00.000Z", who: "boss@example.test", what: "visibility", action: "visibility.update" };
  server.answer = { entries: [entry, entry], total: 7, retentionDays: 90 };
  await act(async () => { root.render(createElement(ActivitySection)); });
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  const text = document.body.textContent ?? "";
  expect(text).toContain("٩٠");
  expect(text).toContain("(٢ من أصل ٧)");
  expect(text).not.toMatch(/[0-9]/);
});

it("opens on the people filter and the day a permission change was made, when Permissions sent it here (spec C-4 test 46)", async () => {
  const { setActivityPrefill } = await import("./access/access-nav");
  const asked: string[] = [];
  const { api } = await import("@/state/store");
  vi.mocked(api).mockImplementation(async (path: string) => { asked.push(path); return server.answer; });
  server.answer = { entries: [], total: 0, retentionDays: 90 };
  setActivityPrefill({ what: "people", from: "2026-11-29", to: "2026-11-29" });
  await act(async () => { root.render(createElement(ActivitySection)); });
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(asked).toEqual(["/api/admin-activity?what=people&from=2026-11-29&to=2026-11-29"]);
});
