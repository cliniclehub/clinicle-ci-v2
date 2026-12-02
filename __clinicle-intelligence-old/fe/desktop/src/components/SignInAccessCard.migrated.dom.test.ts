// @vitest-environment happy-dom
// After migration (config `membership.accounts`) the server refuses new sign-in list entries (K13): the card offers no
// addition, says where people are added now, and still lets the owner take entries off. Before it, nothing changes.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const server = vi.hoisted(() => ({ membership: undefined as unknown, session: { kind: "loopback" } as unknown, calls: [] as Array<{ method: string; path: string; body: unknown }> }));
vi.mock("@/state/store", () => ({
  api: vi.fn(async (path: string, init?: RequestInit) => {
    server.calls.push({ method: init?.method ?? "GET", path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (path === "/api/config" && !init?.method) return { signIn: { admins: ["boss@clinic.test"], members: ["nurse@clinic.test"] }, ...(server.membership ? { membership: server.membership } : {}) };
    return {};
  }),
}));
vi.mock("../lib/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/session")>();
  return { ...actual, readSessionState: vi.fn(async () => server.session) };
});

const { SignInAccessCard } = await import("./SignInAccessCard");
const { seedViewer } = await import("../lib/viewer");
const LOOPBACK = { kind: "loopback" };
const adminSession = (ownerSet: boolean) => ({
  kind: "session", id: "s", label: "", scopes: ["admin", "client"], expiresAt: 0,
  person: { id: "u_admin", email: "admin@clinic.test", name: "Admin", role: "admin", heads: [], departments: [] },
  clinic: { shared: true, approvalDefault: "ask", approvalCeiling: "auto", ownerSet },
});
const signIn = (session: unknown) => { server.session = session; seedViewer(session as never); };
const removable = () => [...host.querySelectorAll("li")].filter((row) => row.querySelector("button")).map((row) => row.textContent?.split(" · ")[0]);

let host: HTMLDivElement;
let root: Root;
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

beforeEach(() => {
  server.calls.length = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

it("offers no addition once the server keeps accounts, but still removes entries", async () => {
  server.membership = { accounts: true };
  signIn(LOOPBACK);
  flushSync(() => root.render(createElement(SignInAccessCard)));
  await settle();
  expect(host.querySelector("form")).toBeNull();
  expect(host.querySelector("[data-sign-in-moved]")!.textContent).toContain("Settings → People");
  const remove = [...host.querySelectorAll<HTMLButtonElement>("li button")];
  expect(remove).toHaveLength(2);
  remove[1]!.click();
  await settle();
  expect(server.calls.at(-1)).toEqual({ method: "PUT", path: "/api/config", body: { signIn: { admins: ["boss@clinic.test"], members: [] } } });
});

it("offers Remove on an admin entry after migration to the owner alone: the server refuses an admin (owner_only)", async () => {
  server.membership = { accounts: true };
  signIn(adminSession(true));
  flushSync(() => root.render(createElement(SignInAccessCard)));
  await settle();
  expect(removable()).toEqual(["nurse@clinic.test"]);
  flushSync(() => root.unmount());
  root = createRoot(host);
  signIn(adminSession(false));
  flushSync(() => root.render(createElement(SignInAccessCard)));
  await settle();
  expect(removable(), "an admin acting as the owner while none is set").toEqual(["boss@clinic.test", "nurse@clinic.test"]);
});

it("keeps the add form on a server that has not migrated", async () => {
  signIn(LOOPBACK);
  server.membership = undefined;
  flushSync(() => root.render(createElement(SignInAccessCard)));
  await settle();
  expect(host.querySelector("form")).not.toBeNull();
  expect(host.querySelector("[data-sign-in-moved]")).toBeNull();
});
