// @vitest-environment happy-dom
// SPEC-P34 P3 §4 test 25: the owner's Support log page (Settings -> Data): hidden without owner-support-log.view, rows grouped by
// session, the retention control (30 to 3650), Refresh, Load more by `before`, the empty and error states, Arabic.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setDigits, setLocale } from "@/lib/i18n";

const server = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; path: string; body: unknown }>,
  pages: [] as Array<unknown>,
  failing: false,
  saveFails: false,
}));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  api: vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    server.calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (method === "PATCH") { if (server.saveFails) throw new Error("Only the owner changes this."); return {}; }
    if (server.failing) throw new Error("Could not reach the server.");
    return server.pages.shift();
  }),
}));

const { seedViewer } = await import("@/lib/viewer");
const { SupportLogSection } = await import("./SupportLogSection");
const { SettingsLook } = await import("./SettingsPrimitives");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SARA = { id: "u_aaaaaaaaaaaaaaaa", email: "sara@clinicle.example", name: "Sara" };
const entry = (seq: number, over: Record<string, unknown> = {}) => ({
  seq, at: Date.UTC(2026, 10, 30, 10, seq), sessionRef: "a".repeat(16), kind: "request", action: "bots.view", method: "GET", path: "/api/platform/bots",
  target: null, status: 200, reason: null, changed: null, account: SARA, ...over,
});
const page = (entries: unknown[], more = false, retentionDays = 365) => ({ entries, more, retentionDays, accounts: [{ ...SARA, present: true }] });

const asOwner = () => seedViewer({ kind: "session", id: "s", label: "", scopes: ["admin", "client"], expiresAt: 0,
  person: { id: "u_olive", email: "olive@clinic.test", name: "Olive", role: "owner", heads: [], departments: [] }, clinic: { shared: true, approvalDefault: "ask", approvalCeiling: "auto", ownerSet: true } } as never);
const asAdmin = () => seedViewer({ kind: "session", id: "s", label: "", scopes: ["admin", "client"], expiresAt: 0,
  person: { id: "u_ada", email: "ada@clinic.test", name: "Ada", role: "admin", heads: [], departments: [] }, clinic: { shared: true, approvalDefault: "ask", approvalCeiling: "auto", ownerSet: true } } as never);

let root: Root;
let host: HTMLDivElement;
const settle = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(300); }); };
const open = async () => {
  await act(async () => { root.render(createElement(SettingsLook.Provider, { value: true }, createElement(SupportLogSection))); });
  await settle();
};
const button = (label: string) => [...host.querySelectorAll("button")].find((one) => one.textContent?.trim() === label) as HTMLButtonElement | undefined;
const click = async (element: Element | undefined) => { await act(async () => { (element as HTMLElement).click(); }); await settle(); };
const typeInto = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const reads = () => server.calls.filter((call) => call.method === "GET").map((call) => call.path);

beforeEach(() => {
  vi.useFakeTimers();
  setLocale("en");
  server.calls.length = 0;
  server.pages = [];
  server.failing = false;
  server.saveFails = false;
  asOwner();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  setLocale("en");
  setDigits("latn");
});

it("is not shown, and asks nothing, without owner-support-log.view", async () => {
  asAdmin();
  await open();
  expect(host.textContent).toBe("");
  expect(server.calls).toEqual([]);
});

it("groups the rows by session under a Signed in header, newest first, and words each result", async () => {
  server.pages = [page([
    entry(5, { sessionRef: "b".repeat(16), action: "updates.run", status: null, target: null }),
    entry(4, { sessionRef: "b".repeat(16), action: "bots.model", method: "PATCH", status: 500, target: { kind: "bot", id: "b-desk", name: "Desk" } }),
    entry(3, { sessionRef: "b".repeat(16), kind: "sign-in", action: "sign-in", method: null, path: null, status: null }),
    entry(2, { action: "refused", status: 403 }),
    entry(1, { action: "password.reset", method: "POST", status: 200, reason: "The owner asked by phone", target: { kind: "person", id: "u_x", name: "olive@clinic.test" } }),
  ])];
  await open();
  const groups = [...host.querySelectorAll("[data-support-session]")];
  expect(groups.map((one) => (one as HTMLElement).dataset.supportSession)).toEqual(["b".repeat(16), "a".repeat(16)]);
  expect(groups[0]!.querySelector("h4")!.textContent).toMatch(/^Signed in /);
  const rows = (group: Element) => [...group.querySelectorAll("tbody tr")].map((row) => [...row.querySelectorAll("td")].map((cell) => cell.textContent));
  expect(rows(groups[0]!).map((row) => row.slice(1))).toEqual([
    ["Sara", "Updated the server", "", "Unknown (the server stopped)", ""],
    ["Sara", "Changed a bot's engine", "Desk", "Failed", ""],
    ["Sara", "Signed in", "", "", ""],
  ]);
  expect(rows(groups[1]!).map((row) => row.slice(1))).toEqual([
    ["Sara", "Tried to open something support can't see", "", "Refused", ""],
    ["Sara", "Reset a password", "olive@clinic.test", "Done", "The owner asked by phone"],
  ]);
  expect(host.querySelector("table")!.getAttribute("aria-label")).toBe("Support log");
  expect([...host.querySelectorAll("th")].slice(0, 6).map((one) => one.textContent)).toEqual(["When", "Who", "What", "On", "Result", "Reason"]);
});

it("says so when support has not signed in, and shows the error with Refresh to try again", async () => {
  server.pages = [page([])];
  await open();
  expect(host.textContent).toContain("Clinicle support hasn't signed in here in this period.");
  server.failing = true;
  await click(button("Refresh"));
  expect(host.querySelector("[role=alert]")!.textContent).toContain("Could not reach the server.");
  server.failing = false;
  server.pages = [page([entry(1)])];
  await click(button("Refresh"));
  expect(host.querySelector("[role=alert]")).toBeNull();
  expect(host.querySelectorAll("tbody tr").length).toBe(1);
  expect(reads().length).toBe(3);
});

it("filters by account and dates, and pages with Load more by the last row's number", async () => {
  server.pages = [page([entry(3), entry(2)], true)];
  await open();
  expect(reads()).toEqual([expect.stringMatching(/^\/api\/support-log\?from=\d{4}-\d\d-\d\d&to=\d{4}-\d\d-\d\d&limit=200$/)]);
  server.pages = [page([entry(1)])];
  await click(button("Load more"));
  expect(reads()[1]).toMatch(/&before=2$/);
  expect(host.querySelectorAll("tbody tr").length).toBe(3);
  expect(button("Load more")).toBeUndefined();
  server.pages = [page([])];
  const select = host.querySelector<HTMLSelectElement>("select")!;
  await act(async () => { select.value = SARA.id; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
  expect(reads()[2]).toContain(`&account=${SARA.id}`);
  expect(reads()[2]).not.toContain("before");
});

it("keeps only the latest request's answer: a Load more that comes back after a filter's reload adds nothing", async () => {
  const OTHER = { id: "u_bbbbbbbbbbbbbbbb", email: "omar@clinicle.example", name: "Omar" };
  server.pages = [page([entry(3, { account: OTHER }), entry(2)], true)];
  await open();
  let late!: (value: unknown) => void;
  server.pages = [new Promise((resolve) => { late = resolve; }), page([entry(2)])];
  await act(async () => { button("Load more")!.click(); });
  const select = host.querySelector<HTMLSelectElement>("select")!;
  await act(async () => { select.value = SARA.id; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
  expect(reads()[2]).toContain(`&account=${SARA.id}`);
  await act(async () => { late(page([entry(1, { account: OTHER })], true)); });
  await settle();
  expect(host.querySelectorAll("tbody tr").length).toBe(1);
  expect(host.textContent).not.toContain("Omar");
  expect(button("Load more")).toBeUndefined();
});

it("saves the retention in days through PATCH /api/config, and blocks Save outside 30 to 3650", async () => {
  server.pages = [page([], false, 365)];
  await open();
  const input = host.querySelector<HTMLInputElement>('input[type="number"]')!;
  expect([input.value, input.min, input.max, input.getAttribute("aria-label")]).toEqual(["365", "30", "3650", "Keep the support log for"]);
  expect(button("Save")!.disabled).toBe(true);
  for (const bad of ["29", "3651", "", "30.5"]) {
    await typeInto(input, bad);
    expect([bad, button("Save")!.disabled]).toEqual([bad, true]);
  }
  expect(host.textContent).toContain("Choose 30 to 3,650 days.");
  await typeInto(input, "90");
  expect(button("Save")!.disabled).toBe(false);
  await click(button("Save"));
  expect(server.calls.filter((call) => call.method === "PATCH")).toEqual([{ method: "PATCH", path: "/api/config", body: { clinic: { supportLogRetentionDays: 90 } } }]);
  expect(button("Save")!.disabled).toBe(true);
});

it("shows the server's words when the retention is refused, and keeps the typed value", async () => {
  server.pages = [page([])];
  server.saveFails = true;
  await open();
  const input = host.querySelector<HTMLInputElement>('input[type="number"]')!;
  await typeInto(input, "90");
  await click(button("Save"));
  expect(host.querySelector("[role=alert]")!.textContent).toContain("Only the owner changes this.");
  expect(host.querySelector<HTMLInputElement>('input[type="number"]')!.value).toBe("90");
});

it("reads in Arabic, right to left, in the digits shown", async () => {
  setLocale("ar");
  setDigits("arab");
  server.pages = [page([entry(1)])];
  await open();
  expect(host.textContent).toContain("سجل الدعم");
  expect(host.textContent).toContain("اطّلع على قائمة الروبوتات");
  expect(host.querySelector("table")!.getAttribute("aria-label")).toBe("سجل الدعم");
  expect(host.querySelector("h4")!.textContent).toContain("سجّل الدخول");
  expect(host.querySelector<HTMLInputElement>('input[type="number"]')!.value).toBe("365");
  expect(host.innerHTML).not.toMatch(/\b(left|right|ml-|mr-|pl-|pr-|text-left|text-right)\b/);
});
