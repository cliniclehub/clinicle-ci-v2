// @vitest-environment happy-dom
// SPEC-P6 D tests 34 to 38: handing an approval to a colleague. The group on Account (hidden when nothing to show; the form
// sends an ISO time with Z and shows the server's words), the People section (others' hand-overs, End now, the owner's
// limit), what a delegate is offered while one is in effect, and Arabic.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { Delegation, DelegationsPage, DepartmentRequest } from "../../../../../be/ai/shared/access";
import { formatLocale, setLocale } from "@/lib/i18n";
import ar from "../../locales/ar.json";
import en from "../../locales/en.json";

const server = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; path: string; body: unknown }>,
  page: null as null | DelegationsPage,
  requests: [] as DepartmentRequest[],
  refusal: null as null | { status: number; message: string },
}));
vi.mock("@/state/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/api")>();
  return {
    ...actual,
    api: vi.fn(async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      server.calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (path === "/api/access/delegations" && method === "GET") return server.page;
      if (path === "/api/access/requests" && method === "GET") return { requests: server.requests };
      if (path === "/api/people") throw new actual.ApiError("Only admins can see everyone.", 403);
      if (method !== "GET" && server.refusal) { const { status, message } = server.refusal; server.refusal = null; throw new actual.ApiError(message, status); }
      return {};
    }),
  };
});

const { publishSession, seedViewer } = await import("../../lib/viewer");
const { publishLiveFrame } = await import("../../lib/live-events");
const { listenViewerUpdates } = await import("../../lib/viewer-updates");
const { DelegationsGroup } = await import("./DelegationsGroup");
const { DelegationsSection } = await import("./DelegationsSection");
const { DepartmentRequestsSection } = await import("./DepartmentRequestsSection");

const KEY = "departments.approve";
const NOW = Date.UTC(2026, 11, 1, 8);
const delegation = (id: string, over: Partial<Delegation> = {}): Delegation => ({
  id, key: KEY, from: { id: "u_ada", name: "Ada" }, to: { id: "u_bob", name: "Bob" }, startsAt: NOW, endsAt: NOW + 2 * 86_400_000, state: "active", mayEnd: true, ...over,
});
const pageOf = (over: Partial<DelegationsPage> = {}): DelegationsPage => ({ keys: [], given: [], received: [], maxDays: 30, limitEditable: false, ...over });
const clinic = { shared: true, approvalDefault: "ask", approvalCeiling: "auto", ownerSet: true };
const session = (role: "owner" | "admin" | "staff", id = "u_ada") => ({ kind: "session", id: "s", label: "", scopes: role === "staff" ? ["client"] : ["admin", "client"], expiresAt: 0,
  person: { id, email: `${id}@acme.test`, name: id, role, heads: [], departments: [] }, clinic }) as never;

let host: HTMLDivElement;
let root: Root;
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
let shown = 0;
const show = async (component: Parameters<typeof createElement>[0]) => { flushSync(() => root.render(createElement(component, { key: ++shown }))); await settle(); };
const click = async (element: Element | null | undefined) => { (element as HTMLElement).click(); await settle(); };
const button = (label: string, within: ParentNode = host) => [...within.querySelectorAll("button")].find((one) => one.textContent?.trim() === label);
const typeInto = async (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
};
const writes = () => server.calls.filter((call) => call.method !== "GET").map(({ method, path, body }) => ({ method, path, body }));

beforeEach(() => {
  setLocale("en");
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, json: async () => ({}) })));
  server.calls.length = 0;
  server.page = pageOf();
  server.requests = [];
  server.refusal = null;
  seedViewer(session("admin"));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { flushSync(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); seedViewer({ kind: "loopback" }); });

it("34: the group is hidden for a staff member with nothing handed over, and offers Hand over… to an admin", async () => {
  await show(DelegationsGroup);
  expect(host.textContent).toBe("");
  server.page = pageOf({ keys: [KEY] });
  await show(DelegationsGroup);
  expect(host.querySelector("h3")!.textContent).toBe("Hand over approvals");
  expect(button("Hand over…")).toBeDefined();
  expect(host.querySelector("form")).toBeNull();
});

it("34: a staff member who was handed an approval sees it, with Hand back and no Hand over…", async () => {
  server.page = pageOf({ received: [delegation("dl_1", { to: { id: "u_zed", name: "Zed" } })] });
  await show(DelegationsGroup);
  expect(host.textContent).toContain("Ada handed this to you");
  expect(host.textContent).toContain("In effect");
  expect(button("Hand over…")).toBeUndefined();
  await click(button("Hand back"));
  expect(writes()).toEqual([{ method: "POST", path: "/api/access/delegations/dl_1/revoke", body: undefined }]);
});

it("34: a hand-over that is not in effect says why, and End now ends one this person gave", async () => {
  server.page = pageOf({ keys: [KEY], given: [delegation("dl_2", { state: "paused" }), delegation("dl_3", { state: "upcoming" })] });
  await show(DelegationsGroup);
  expect(host.textContent).toContain("Not in effect: Ada no longer has this approval");
  expect(host.textContent).toContain("Starts later");
  await click(button("End now"));
  expect(writes()[0]).toEqual({ method: "POST", path: "/api/access/delegations/dl_2/revoke", body: undefined });
});

it("35: the form sends the end as an ISO time with Z read from the local input, and no start when it was left as it opened", async () => {
  server.page = pageOf({ keys: [KEY] });
  await show(DelegationsGroup);
  await click(button("Hand over…"));
  const [to, , until] = [...host.querySelectorAll<HTMLInputElement>("form input")];
  expect(button("Hand over", host.querySelector("form")!)!.hasAttribute("disabled")).toBe(true);
  await typeInto(to!, " bob@acme.test ");
  await typeInto(until!, "2026-12-05T09:30");
  await click(button("Hand over", host.querySelector("form")!));
  const sent = writes()[0]!.body as { endsAt: string };
  expect(writes()).toEqual([{ method: "POST", path: "/api/access/delegations", body: { key: KEY, to: "bob@acme.test", endsAt: new Date("2026-12-05T09:30").toISOString() } }]);
  expect(sent.endsAt).toMatch(/Z$/);
  expect(host.querySelector("form"), "the form closes once it is saved").toBeNull();
});

it("35: a start set by hand is sent too, and a refusal shows the server's words in an alert", async () => {
  server.page = pageOf({ keys: [KEY] });
  await show(DelegationsGroup);
  await click(button("Hand over…"));
  const [to, from, until] = [...host.querySelectorAll<HTMLInputElement>("form input")];
  await typeInto(to!, "bob@acme.test");
  await typeInto(from!, "2026-12-03T08:00");
  await typeInto(until!, "2026-12-02T08:00");
  server.refusal = { status: 400, message: "Set a start and an end, with the end after the start and still to come." };
  await click(button("Hand over", host.querySelector("form")!));
  expect(writes()[0]!.body).toEqual({ key: KEY, to: "bob@acme.test", startsAt: new Date("2026-12-03T08:00").toISOString(), endsAt: new Date("2026-12-02T08:00").toISOString() });
  expect(host.querySelector("[role=alert]")!.textContent).toBe("Set a start and an end, with the end after the start and still to come.");
  expect(host.querySelector("form"), "the form stays so it can be fixed").not.toBeNull();
  await click(button("Cancel"));
  expect(host.querySelector("form")).toBeNull();
});

it("36: while a hand-over is in effect the delegate is offered the department requests, and not after the edge", async () => {
  let delegated: unknown = null;
  const staff = session("staff", "u_zed");
  vi.stubGlobal("fetch", vi.fn(async (path: string) => new Response(JSON.stringify(path === "/api/auth/session" ? staff : { boxes: [], ...(delegated ? { delegated } : {}) }), { status: 200 })));
  server.requests = [{ id: "r1", department: "Sales", person: { id: "u_dan", name: "Dan", email: "dan@acme.test", status: "active" }, requestedBy: { id: "u_bob", name: "Bob" },
    at: NOW, status: "pending", via: { id: "u_ada", name: "Ada" } }];
  const stop = listenViewerUpdates();
  try {
    publishSession(staff);
    await show(DepartmentRequestsSection);
    expect(host.textContent, "no hand-over, no requests").toBe("");
    delegated = [{ key: KEY, from: "Ada" }];
    publishLiveFrame({ kind: "access" } as never);
    await vi.waitFor(() => expect(host.querySelector('[data-request="r1"]')).not.toBeNull());
    expect(host.querySelector('[data-request="r1"]')!.textContent).toContain("For Ada");
    delegated = null;
    publishLiveFrame({ kind: "access" } as never);
    await vi.waitFor(() => expect(host.textContent).toBe(""));
  } finally {
    stop();
  }
});

it("37: the People section lists others' hand-overs for an admin, with End now; a head without access.view sees none", async () => {
  server.page = pageOf({ keys: [KEY], others: [delegation("dl_9", { from: { id: "u_cy", name: "Cy" }, to: { id: "u_di", name: "Di" } }), delegation("dl_8", { mayEnd: false })] });
  await show(DelegationsSection);
  expect(host.querySelector("h3")!.textContent).toBe("Approvals handed over");
  expect(host.textContent).toContain("Cy handed this to Di");
  expect(host.querySelectorAll("button")).toHaveLength(1);
  await click(button("End now"));
  expect(writes()).toEqual([{ method: "POST", path: "/api/access/delegations/dl_9/revoke", body: undefined }]);
  expect(host.querySelector("input"), "only the owner sets the limit").toBeNull();
  server.page = pageOf({ given: [delegation("dl_7")] });
  await show(DelegationsSection);
  expect(host.textContent).toBe("");
});

it("37: the owner always sees the longest hand-over and sets it, with the server's refusal shown", async () => {
  seedViewer(session("owner"));
  server.page = pageOf({ limitEditable: true, maxDays: 30 });
  await show(DelegationsSection);
  const field = host.querySelector<HTMLInputElement>("input")!;
  expect(field.value).toBe("30");
  expect(host.textContent).toContain("Longest hand-over (days)");
  await typeInto(field, "400");
  expect(button("Save")!.hasAttribute("disabled")).toBe(true);
  await typeInto(field, "7");
  await click(button("Save"));
  expect(writes()).toEqual([{ method: "PUT", path: "/api/access/delegations/limit", body: { maxDays: 7 } }]);
  server.refusal = { status: 403, message: "Only the clinic's owner can do this." };
  await typeInto(field, "9");
  await click(button("Save"));
  expect(host.querySelector("[role=alert]")!.textContent).toContain("Only the clinic's owner can do this.");
});

it("38: Arabic has every new word, the group reads right to left and the window reads من … إلى …", async () => {
  const keys = Object.keys(en).filter((key) => key.startsWith("access.delegations.") || key === "access.requests.for" || key.startsWith("activity.action.delegation."));
  expect(keys.length).toBeGreaterThan(20);
  expect(keys.filter((key) => !(key in ar))).toEqual([]);
  setLocale("ar");
  expect(document.documentElement.dir).toBe("rtl");
  const row = delegation("dl_4", { to: { id: "u_zed", name: "Zed" } });
  server.page = pageOf({ keys: [KEY], received: [row] });
  await show(DelegationsGroup);
  const when = (at: number) => new Date(at).toLocaleString(formatLocale());
  expect(host.querySelector("h3")!.textContent).toBe("تفويض الموافقات");
  expect(host.textContent).toContain(`من ${when(row.startsAt)} إلى ${when(row.endsAt)}`);
  expect(host.textContent).toContain("فوّضك Ada بهذا");
  setLocale("en");
});
