// @vitest-environment happy-dom
// Spec D tests 20 and 28 (D2): the Account page for a clinic account (in a browser and in the desktop window), and the Data
// page by role (Activity in the desktop window for a person admin; Conversations and retention by role).
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { fullContext, type SettingsContext } from "../settings-index";

const server = vi.hoisted(() => ({ calls: [] as Array<{ method: string; path: string; body: unknown }>, refusal: null as null | { status: number; message: string } }));
vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  return {
    ...actual,
    useStore: () => ({ state: { config: { shared: true } }, dispatch: () => undefined }),
    api: async (path: string, init?: RequestInit) => {
      server.calls.push({ method: init?.method ?? "GET", path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (server.refusal) throw new actual.ApiError(server.refusal.message, server.refusal.status);
      return {};
    },
  };
});
vi.mock("@/state/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/api")>();
  return {
    ...actual,
    api: async (path: string, init?: RequestInit) => {
      server.calls.push({ method: init?.method ?? "GET", path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (server.refusal) throw new actual.ApiError(server.refusal.message, server.refusal.status);
      return {};
    },
  };
});
vi.mock("../account-summary", () => ({
  useAccountSummary: () => ({ signedIn: null, email: null, plan: null, paid: false }),
  useYou: () => ({ profile: undefined, session: null }),
}));
vi.mock("../../ActivitySection", () => ({ ActivitySection: () => createElement("div", { "data-stub-activity": "" }) }));
vi.mock("../../AttachmentStorageSettings", () => ({ AttachmentStorageSettings: () => createElement("div", { "data-stub-storage": "" }) }));
vi.mock("../../ThreadCleanupSettings", () => ({ ThreadCleanupSettings: () => createElement("div", { "data-stub-retention": "" }) }));
vi.mock("../../clinic/ClinicConversationsSection", () => ({ ClinicConversationsSection: () => createElement("div", { "data-stub-conversations": "" }) }));

const { seedViewer } = await import("@/lib/viewer");
const { SettingsShellContext } = await import("../settings-shell");
const { AccountPage } = await import("./AccountPages");
const { DataPage } = await import("./DataPages");

const clinic = { shared: true, approvalDefault: "ask", approvalCeiling: "auto", ownerSet: true };
const person = (role: "owner" | "admin" | "staff", heads: string[] = []) => ({
  id: "u_ada", email: "ada@clinic.example", name: "Ada Lovelace", role, heads, departments: ["Nursing", "Billing"],
});
const signIn = (role: "owner" | "admin" | "staff", heads: string[] = []) =>
  seedViewer({ kind: "session", id: "s", label: "", scopes: role === "staff" ? ["client"] : ["admin", "client"], expiresAt: 0, person: person(role, heads), clinic } as never);

let host: HTMLDivElement;
let root: Root;
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const place = { name: "Clinic", kind: "server" as const, color: null, named: true };
const render = async (page: () => ReturnType<typeof createElement>, ctx: SettingsContext) => {
  flushSync(() => root.render(createElement(SettingsShellContext.Provider, { value: { ctx, place, page: "account", anchor: null, go: () => undefined } }, createElement(page))));
  await settle();
};
const browserCtx = (over: Partial<SettingsContext> = {}) => fullContext({ desktop: false, here: false, cloud: false, plan: false, environments: false, clinic: true, admin: false, owner: false, ...over });

beforeEach(() => {
  setLocale("en");
  server.calls.length = 0;
  server.refusal = null;
  delete (window as { ogb?: unknown }).ogb;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  delete (window as { ogb?: unknown }).ogb;
});

const typeInto = (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

it.each([["a browser", false], ["the desktop window", true]])("shows a clinic account its name, role, departments, Change password and Sign out in %s", async (_, desktop) => {
  if (desktop) (window as { ogb?: unknown }).ogb = {};
  signIn("staff", ["Nursing"]);
  await render(AccountPage, browserCtx({ desktop, here: false }));
  const group = host.querySelector("[data-clinic-account]")!;
  expect(group).not.toBeNull();
  expect(group.textContent).toContain("Signed in as Ada Lovelace");
  expect(group.textContent).toContain("ada@clinic.example");
  expect(group.textContent).toContain("Head of department");
  expect(group.textContent).toContain("Nursing and Billing");
  expect(group.querySelector("[data-clinic-change-password]")).not.toBeNull();
  expect(group.querySelector("[data-clinic-sign-out]")).not.toBeNull();
});

it("leaves the old Account group for a loopback owner", async () => {
  seedViewer({ kind: "loopback" });
  await render(AccountPage, fullContext({ desktop: false, here: false }));
  expect(host.querySelector("[data-clinic-account]")).toBeNull();
  expect(host.textContent).toContain("Signed in to");
});

it("changes the person's own password through POST /api/me/password, after the client checks", async () => {
  signIn("admin");
  await render(AccountPage, browserCtx({ admin: true }));
  host.querySelector<HTMLElement>("[data-clinic-change-password]")!.click();
  await settle();
  const dialog = document.querySelector('[data-settings-dialog]')!;
  const fields = [...dialog.querySelectorAll<HTMLInputElement>("input[type=password]")];
  expect(fields).toHaveLength(3);
  const submit = dialog.querySelector<HTMLButtonElement>("[data-clinic-password-submit]")!;
  typeInto(fields[0]!, "Current-password-1");
  typeInto(fields[1]!, "short");
  typeInto(fields[2]!, "short");
  submit.click();
  await settle();
  expect(server.calls.filter((call) => call.method === "POST")).toEqual([]);
  expect(dialog.textContent).toContain("At least 12 characters.");
  typeInto(fields[1]!, "x".repeat(257));
  typeInto(fields[2]!, "x".repeat(257));
  submit.click();
  await settle();
  expect(server.calls.filter((call) => call.method === "POST"), "longer than the server's 256 is caught first").toEqual([]);
  expect(dialog.textContent).toContain("(at most 256)");
  const username = dialog.querySelector<HTMLInputElement>('input[autocomplete="username"]')!;
  expect(username.value, "a password manager saves the new one under the account").toBe("ada@clinic.example");
  expect(username.hidden).toBe(true);
  typeInto(fields[1]!, "A-brand-new-password-2");
  typeInto(fields[2]!, "A-different-one-3");
  submit.click();
  await settle();
  expect(dialog.textContent).toContain("The two new passwords don't match.");
  typeInto(fields[2]!, "A-brand-new-password-2");
  submit.click();
  await settle();
  expect(server.calls.filter((call) => call.method === "POST")).toEqual([
    { method: "POST", path: "/api/me/password", body: { currentPassword: "Current-password-1", newPassword: "A-brand-new-password-2" } },
  ]);
  expect(document.body.textContent).toContain("Your password is changed.");
  expect(JSON.stringify({ ...localStorage })).not.toContain("brand-new");
});

it("shows the server's refusal when the current password is wrong", async () => {
  signIn("staff");
  await render(AccountPage, browserCtx());
  host.querySelector<HTMLElement>("[data-clinic-change-password]")!.click();
  await settle();
  const dialog = document.querySelector('[data-settings-dialog]')!;
  const fields = [...dialog.querySelectorAll<HTMLInputElement>("input[type=password]")];
  server.refusal = { status: 401, message: "That password is wrong." };
  typeInto(fields[0]!, "wrong-password-123");
  typeInto(fields[1]!, "A-brand-new-password-2");
  typeInto(fields[2]!, "A-brand-new-password-2");
  dialog.querySelector<HTMLButtonElement>("[data-clinic-password-submit]")!.click();
  await settle();
  expect(dialog.querySelector('[role="alert"]')?.textContent).toContain("That password is wrong.");
});

it("shows the Data page by role: Activity in the desktop window for a person admin, retention to the owner only", async () => {
  (window as { ogb?: unknown }).ogb = {};
  signIn("admin");
  await render(DataPage, browserCtx({ desktop: true, admin: true, owner: false, conversationsPrivate: true }));
  expect(host.querySelector("[data-stub-activity]")).not.toBeNull();
  expect(host.querySelector("[data-stub-conversations]")).not.toBeNull();
  await render(DataPage, browserCtx({ desktop: true, admin: true, owner: false, conversationsPrivate: false }));
  expect(host.querySelector("[data-stub-conversations]"), "a clinic server not shared yet has no Conversations").toBeNull();
  expect(host.querySelector("[data-stub-retention]")).toBeNull();
  signIn("owner");
  await render(DataPage, browserCtx({ desktop: true, admin: true, owner: true }));
  expect(host.querySelector("[data-stub-retention]")).not.toBeNull();
});

it("keeps today's Data page for a loopback owner in the desktop window: no Activity, no Conversations", async () => {
  (window as { ogb?: unknown }).ogb = {};
  seedViewer({ kind: "loopback" });
  await render(DataPage, fullContext({ desktop: true }));
  expect(host.querySelector("[data-stub-activity]")).toBeNull();
  expect(host.querySelector("[data-stub-conversations]")).toBeNull();
  expect(host.querySelector("[data-stub-retention]")).not.toBeNull();
});
