// @vitest-environment happy-dom
// SPEC-P6 R-S1: the "Branch name" row in Settings -> Overview: shown to an admin only, reads and renames the default site
// (GET /api/sites, PUT /api/sites/default), refuses a blank or long name before the round trip, shows the server's refusal, and
// keeps the clinic's own text as it is in Arabic.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";

const server = vi.hoisted(() => ({ calls: [] as Array<{ method: string; path: string; body: unknown }>, name: "Main branch", refusal: "", loadRefusal: "" }));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  api: vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    server.calls.push({ method, path, body });
    if (method === "GET" && server.loadRefusal) throw new Error(server.loadRefusal);
    if (method === "PUT") {
      if (server.refusal) throw new Error(server.refusal);
      server.name = body.name.trim();
    }
    return { id: "s_aaaaaaaaaaaaaaaa", name: server.name };
  }),
}));

const { seedViewer } = await import("@/lib/viewer");
const { BranchNameRow } = await import("./BranchNameRow");
const { SettingsLook } = await import("./SettingsPrimitives");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const as = (role: "admin" | "staff") => seedViewer({ kind: "session", id: "s", label: "", scopes: role === "admin" ? ["admin", "client"] : ["client"], expiresAt: 0,
  person: { id: "u_ada", email: "ada@clinic.test", name: "Ada", role, heads: [], departments: [] }, clinic: { shared: true, approvalDefault: "ask", approvalCeiling: "auto", ownerSet: true } } as never);

let root: Root;
let host: HTMLDivElement;
const open = async () => { await act(async () => { root.render(createElement(SettingsLook.Provider, { value: true }, createElement(BranchNameRow))); }); };
const input = () => host.querySelector<HTMLInputElement>("input")!;
const save = () => [...host.querySelectorAll("button")].find((one) => one.textContent?.trim() === "Save") as HTMLButtonElement;
const typeInto = async (value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), value);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
};

beforeEach(() => {
  setLocale("en");
  server.calls.length = 0;
  server.name = "Main branch";
  server.refusal = "";
  server.loadRefusal = "";
  as("admin");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  setLocale("en");
});

it("is not shown, and asks nothing, to staff", async () => {
  as("staff");
  await open();
  expect(host.textContent).toBe("");
  expect(server.calls).toEqual([]);
});

it("shows the saved name under Branch name, and saves a new one trimmed", async () => {
  await open();
  expect(host.textContent).toContain("Branch name");
  expect(input().value).toBe("Main branch");
  expect(save().disabled).toBe(true);
  await typeInto("  North clinic ");
  expect(save().disabled).toBe(false);
  await act(async () => { save().click(); });
  expect(server.calls).toEqual([{ method: "GET", path: "/api/sites", body: undefined }, { method: "PUT", path: "/api/sites/default", body: { name: "North clinic" } }]);
  expect(input().value).toBe("North clinic");
  expect(save().disabled).toBe(true);
});

it("will not send a blank or a 61-character name, and shows the server's refusal", async () => {
  await open();
  await typeInto("   ");
  expect(save().disabled).toBe(true);
  await typeInto("n".repeat(61));
  expect(save().disabled).toBe(true);
  await typeInto("Clinic");
  server.refusal = "Only an admin can do this.";
  await act(async () => { save().click(); });
  expect(host.querySelector("[role=alert]")!.textContent).toContain("Only an admin can do this.");
  expect(input().value).toBe("Clinic");
});

it("counts characters as the table CHECK does, so an emoji counts once", async () => {
  await open();
  await typeInto("🏥".repeat(60));
  expect(save().disabled).toBe(false);
  expect(input().maxLength).toBeGreaterThanOrEqual(2 * 61);
  await typeInto("🏥".repeat(61));
  expect(save().disabled).toBe(true);
});

it("says the name could not be loaded, not saved, when GET /api/sites fails", async () => {
  server.loadRefusal = "The server is busy.";
  await open();
  const alert = host.querySelector("[role=alert]")!.textContent;
  expect(alert).toContain("Couldn't load the branch name: The server is busy.");
  expect(alert).not.toContain("save");
});

it("shows the clinic's own name unchanged in Arabic, with the label in Arabic", async () => {
  setLocale("ar");
  server.name = "Main branch";
  await open();
  expect(input().value).toBe("Main branch");
  expect(host.textContent).not.toContain("Branch name");
  expect(host.textContent).toContain("اسم الفرع");
});
