// @vitest-environment happy-dom
// Spec C-4 tests 38 to 40: heads' requests to add people (G4). A head's add that waits shows the sent notice and a pending chip they
// can withdraw; an admin sees each request with Approve and Deny, and the server's refusal when it was already answered.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { DepartmentRequest } from "../../../../../be/ai/shared/access";
import type { WireTeamRoles } from "../../../../../be/ai/shared/team-roles";
import { setLocale } from "@/lib/i18n";

const server = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; path: string; body: unknown }>,
  requests: [] as DepartmentRequest[],
  /** The next PATCH of a department's people waits for approval. */
  waits: null as null | DepartmentRequest,
  refusal: null as null | { status: number; message: string; body?: Record<string, unknown> },
}));
const SALES: WireTeamRoles = { department: "Sales", members: ["bob@acme.test"], managers: ["bob@acme.test"], access: "view" };
vi.mock("@/state/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/api")>();
  return {
    ...actual,
    api: vi.fn(async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      server.calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (path === "/api/teams/people") return { admin: false, teams: [SALES], people: [{ email: "bob@acme.test" }, { email: "dan@acme.test", name: "Dan" }] };
      if (path === "/api/access/requests" && method === "GET") return { requests: server.requests.filter((one) => one.status === "pending") };
      if (method !== "GET" && server.refusal && path.startsWith("/api/access/")) { const { status, message, body } = server.refusal; server.refusal = null; throw new actual.ApiError(message, status, body); }
      if (path === "/api/teams/Sales/people" && method === "PATCH" && server.waits) { server.requests = [server.waits]; return { request: server.waits, code: "approval_needed" }; }
      if (method === "POST" || method === "DELETE") server.requests = server.requests.filter((one) => !path.includes(one.id));
      return {};
    }),
  };
});

const { seedViewer } = await import("../../lib/viewer");
const { publishLiveFrame } = await import("../../lib/live-events");
const { setTeamRoles } = await import("@/state/team-roles");
const { DepartmentRequestsSection } = await import("./DepartmentRequestsSection");
const { DepartmentPeopleSection } = await import("../DepartmentPeopleSection");

const request = (id: string, over: Partial<DepartmentRequest> = {}): DepartmentRequest => ({
  id, department: "Sales", person: { id: "u_dan", name: "Dan", email: "dan@acme.test", status: "active" }, requestedBy: { id: "u_bob", name: "Bob" }, at: Date.UTC(2026, 10, 29), status: "pending", ...over,
});
const signIn = (role: "admin" | "staff", id: string, heads: string[] = []) => seedViewer({ kind: "session", id: "s", label: "", scopes: role === "admin" ? ["admin", "client"] : ["client"], expiresAt: 0,
  person: { id, email: `${id}@acme.test`, name: id, role, heads, departments: heads }, clinic: { shared: true, approvalDefault: "ask", approvalCeiling: "auto", ownerSet: true } } as never);

let host: HTMLDivElement;
let root: Root;
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const show = async (component: Parameters<typeof createElement>[0]) => { flushSync(() => root.render(createElement(component))); await settle(); };
const click = async (element: Element | null | undefined) => { (element as HTMLElement).click(); await settle(); };
const button = (label: string, within: ParentNode = host) => [...within.querySelectorAll("button")].find((one) => one.textContent?.trim() === label);
const row = (id: string) => host.querySelector<HTMLElement>(`[data-request="${id}"]`);
const writes = () => server.calls.filter((call) => call.method !== "GET").map(({ method, path, body }) => ({ method, path, body }));

beforeEach(() => {
  setLocale("en");
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, json: async () => ({}) })));
  server.calls.length = 0;
  server.requests = [];
  server.waits = null;
  server.refusal = null;
  setTeamRoles(null);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { flushSync(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); setTeamRoles(null); seedViewer({ kind: "loopback" }); });

it("a head's add that waits for an admin shows the sent notice and a chip with Withdraw, which sends DELETE", async () => {
  signIn("staff", "u_bob", ["Sales"]);
  server.waits = request("r1");
  await show(DepartmentPeopleSection);
  const add = host.querySelector<HTMLSelectElement>('[data-department-add="member"]')!;
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(add, "dan@acme.test");
  add.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  expect(writes()).toEqual([{ method: "PATCH", path: "/api/teams/Sales/people", body: { add: { members: ["dan@acme.test"] } } }]);
  expect(host.querySelector("[role=status]")!.textContent).toBe("Sent to an admin for approval. Dan joins Sales once an admin approves.");
  const chip = host.querySelector<HTMLElement>('[data-department-request="r1"]')!;
  expect(chip.textContent).toContain("Dan");
  expect(chip.textContent).toContain("Waiting for an admin");
  expect(host.querySelector('[data-department-chips="people"] [data-department-person="dan@acme.test"]'), "not a member yet").toBeNull();
  await click(button("Withdraw", chip));
  expect(writes().at(-1)).toEqual({ method: "DELETE", path: "/api/access/requests/r1", body: undefined });
  expect(host.querySelector('[data-department-request="r1"]')).toBeNull();
});

it("shows a head's pending request as it is, from the list, with no Withdraw on someone else's", async () => {
  signIn("staff", "u_bob", ["Sales"]);
  server.requests = [request("r1"), request("r2", { requestedBy: { id: "u_other", name: "Other" } })];
  await show(DepartmentPeopleSection);
  expect(button("Withdraw", host.querySelector('[data-department-request="r1"]')!)).toBeDefined();
  expect(button("Withdraw", host.querySelector('[data-department-request="r2"]')!)).toBeUndefined();
});

it("shows an admin each pending request; Approve and Deny send A14 and A15 and the row leaves; the section is hidden with none", async () => {
  signIn("admin", "u_admin");
  server.requests = [request("r1"), request("r2", { person: { id: "u_eve", name: "Eve", email: "eve@acme.test", status: "active" } })];
  await show(DepartmentRequestsSection);
  expect(host.querySelector("h3")!.textContent).toBe("Requests from heads of department");
  expect(row("r1")!.textContent).toContain("Bob asks to add Dan to Sales.");
  expect(row("r1")!.textContent).toContain(`Asked ${new Date(Date.UTC(2026, 10, 29)).toLocaleDateString("en")}`);
  await click(button("Approve", row("r1")!));
  expect(writes()).toEqual([{ method: "POST", path: "/api/access/requests/r1/approve", body: undefined }]);
  expect(row("r1")).toBeNull();
  await click(button("Deny", row("r2")!));
  expect(writes().at(-1)).toEqual({ method: "POST", path: "/api/access/requests/r2/deny", body: undefined });
  expect(host.textContent).toBe("");
});

it("shows the server's words when a request was already answered, and keeps the row until the list is read again", async () => {
  signIn("admin", "u_admin");
  server.requests = [request("r1")];
  await show(DepartmentRequestsSection);
  server.refusal = { status: 409, message: "This request was already answered or withdrawn.", body: { code: "request_closed" } };
  await click(button("Approve", row("r1")!));
  expect(host.querySelector("[role=alert]")!.textContent).toBe("This request was already answered or withdrawn.");
  server.requests = [];
  publishLiveFrame({ kind: "access.requests" } as never);
  await settle();
  expect(row("r1")).toBeNull();
});

it("a request for a turned-off account says so and can't be approved, only denied", async () => {
  signIn("admin", "u_admin");
  server.requests = [request("r1", { person: { id: "u_dan", name: "Dan", email: "dan@acme.test", status: "disabled" } })];
  await show(DepartmentRequestsSection);
  expect(row("r1")!.textContent).toContain("This account is turned off.");
  expect(button("Approve", row("r1")!)!.hasAttribute("disabled")).toBe(true);
  expect(button("Deny", row("r1")!)!.hasAttribute("disabled")).toBe(false);
});

it("shows an account that may not approve nothing", async () => {
  signIn("staff", "u_zed");
  await show(DepartmentRequestsSection);
  expect(host.textContent).toBe("");
  expect(server.calls).toEqual([]);
});
