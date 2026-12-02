// @vitest-environment happy-dom
// SPEC-P34 P4 §3.6, "APIs checked by role": the registered list with its marks, the candidates, Add (PUT with a name; for a
// server, the whole server or one tool) and Remove (DELETE after a confirm), the server's refusal in words, who sees the
// buttons, Arabic reading right to left, and the registered tool as an api-tool row of the permission table.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { ApiToolRow } from "../../../../../be/ai/shared/access";
import { setLocale } from "@/lib/i18n";
import { boxKey } from "./model";
import { boxes, CATALOG, ITEMS } from "./test-fixtures";

const server = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; path: string; body: unknown }>,
  tools: [] as ApiToolRow[],
  refusal: null as null | { status: number; message: string; body?: Record<string, unknown> },
  fail: false,
}));
vi.mock("@/state/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/api")>();
  return {
    ...actual,
    api: vi.fn(async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      server.calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (path === "/api/access/api-tools") {
        if (server.fail) throw new Error("down");
        return { tools: server.tools };
      }
      if (method !== "GET" && server.refusal) { const { status, message, body } = server.refusal; server.refusal = null; throw new actual.ApiError(message, status, body); }
      const id = decodeURIComponent(path.replace("/api/access/api-tools/", ""));
      if (method === "PUT") {
        const { name } = JSON.parse(String(init!.body)) as { name: string };
        server.tools = [...server.tools.filter((row) => row.id !== id), { id, name, kind: id.startsWith("tool_") ? "task" : id.split(":").length > 2 ? "mcp-tool" : "mcp-server", registered: true, present: true }];
        return server.tools.find((row) => row.id === id);
      }
      if (method === "DELETE") server.tools = server.tools.filter((row) => row.id !== id);
      return {};
    }),
  };
});

const { seedViewer } = await import("@/lib/viewer");
const { ApiToolsSection } = await import("./ApiToolsSection");
const { PermissionTable } = await import("./PermissionTable");

const row = (id: string, name: string, over: Partial<ApiToolRow> = {}): ApiToolRow =>
  ({ id, name, kind: id.startsWith("tool_") ? "task" : "mcp-server", registered: true, present: true, ...over });
const signIn = (role: "admin" | "staff") => seedViewer({ kind: "session", id: "s", label: "", scopes: role === "admin" ? ["admin", "client"] : ["client"], expiresAt: 0,
  person: { id: "u_x", email: "x@acme.test", name: "X", role, heads: [], departments: [] }, clinic: { shared: true, approvalDefault: "ask", approvalCeiling: "auto", ownerSet: true } } as never);

let host: HTMLDivElement;
let root: Root;
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const show = async () => { flushSync(() => root.render(createElement(ApiToolsSection))); await settle(); };
const click = async (element: Element | null | undefined) => { (element as HTMLElement).click(); await settle(); };
const type = async (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
};
const named = (label: string, within: ParentNode = document) => [...within.querySelectorAll("button")].find((one) => one.getAttribute("aria-label") === label || one.textContent?.trim() === label);
const line = (id: string) => host.querySelector<HTMLElement>(`[data-api-tool="${id}"]`);
const writes = () => server.calls.filter((call) => call.method !== "GET").map(({ method, path, body }) => ({ method, path, body }));

beforeEach(() => {
  setLocale("en");
  signIn("admin");
  server.calls.length = 0;
  server.tools = [];
  server.refusal = null;
  server.fail = false;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { flushSync(() => root.unmount()); host.remove(); document.body.innerHTML = ""; seedViewer({ kind: "loopback" }); });

it("lists registered tools first with the automatic mark, then the candidates, and says a gone connection is still closed", async () => {
  server.tools = [
    row("mcp:lab", "Lab results", { auto: true }),
    row("tool_old", "Old tool", { present: false }),
    row("mcp:crm", "crm", { registered: false }),
  ];
  await show();
  const ids = [...host.querySelectorAll("[data-api-tool]")].map((one) => one.getAttribute("data-api-tool"));
  expect(ids).toEqual(["mcp:lab", "tool_old", "mcp:crm"]);
  expect(host.querySelector("h3")!.textContent).toBe("APIs checked by role");
  expect(host.textContent).toContain("Only people whose roles include one of these can use it. Others work as before.");
  expect(line("mcp:lab")!.textContent).toContain("Added automatically");
  expect(line("tool_old")!.textContent).toContain("Not found any more: still blocked");
  expect(line("mcp:lab")!.textContent).not.toContain("Not found any more");
  expect(named("Remove Lab results", line("mcp:lab")!), "registered rows can be removed").toBeDefined();
  expect(named("Add crm", line("mcp:crm")!), "candidates can be added").toBeDefined();
  expect(named("Remove crm", line("mcp:crm")!)).toBeUndefined();
});

it("Add sends PUT with the name typed, the whole server by default, and the new row moves to the registered list", async () => {
  server.tools = [row("mcp:crm", "crm", { registered: false })];
  await show();
  await click(named("Add crm"));
  const dialog = document.querySelector<HTMLElement>("[role=dialog]")!;
  const name = dialog.querySelector<HTMLInputElement>("input[data-api-tool-name]")!;
  expect(name.value).toBe("crm");
  await type(name, "Patient CRM");
  await click(named("Add", dialog));
  expect(writes()).toEqual([{ method: "PUT", path: "/api/access/api-tools/mcp%3Acrm", body: { name: "Patient CRM" } }]);
  expect(document.querySelector("[role=dialog]")).toBeNull();
  expect(line("mcp:crm")!.textContent).toContain("Patient CRM");
  expect(named("Remove Patient CRM", line("mcp:crm")!)).toBeDefined();
});

it("One tool asks for the tool's name and registers mcp:<server>:<tool> named after the tool; a blank tool name keeps Add off", async () => {
  server.tools = [row("mcp:crm", "crm", { registered: false })];
  await show();
  await click(named("Add crm"));
  const dialog = document.querySelector<HTMLElement>("[role=dialog]")!;
  expect(dialog.querySelector("input[data-api-tool-tool]"), "the whole server is chosen first").toBeNull();
  await click(named("One tool", dialog));
  const tool = dialog.querySelector<HTMLInputElement>("input[data-api-tool-tool]")!;
  expect(named("Add", dialog)!.hasAttribute("disabled")).toBe(true);
  await type(tool, "lookup");
  expect(dialog.querySelector<HTMLInputElement>("input[data-api-tool-name]")!.value, "the default name says which tool").toBe("crm: lookup");
  await click(named("Add", dialog));
  expect(writes()).toEqual([{ method: "PUT", path: "/api/access/api-tools/mcp%3Acrm%3Alookup", body: { name: "crm: lookup" } }]);
  expect(line("mcp:crm:lookup")).not.toBeNull();
});

it("One tool keeps a name the admin typed", async () => {
  server.tools = [row("mcp:crm", "crm", { registered: false })];
  await show();
  await click(named("Add crm"));
  const dialog = document.querySelector<HTMLElement>("[role=dialog]")!;
  await type(dialog.querySelector<HTMLInputElement>("input[data-api-tool-name]")!, "CRM lookup");
  await click(named("One tool", dialog));
  await type(dialog.querySelector<HTMLInputElement>("input[data-api-tool-tool]")!, "lookup");
  await click(named("Add", dialog));
  expect(writes()).toEqual([{ method: "PUT", path: "/api/access/api-tools/mcp%3Acrm%3Alookup", body: { name: "CRM lookup" } }]);
});

it("a task tool candidate is added by its own id with no server choice", async () => {
  server.tools = [row("tool_lab", "Lab results", { registered: false })];
  await show();
  await click(named("Add Lab results"));
  const dialog = document.querySelector<HTMLElement>("[role=dialog]")!;
  expect(named("One tool", dialog)).toBeUndefined();
  await click(named("Add", dialog));
  expect(writes()).toEqual([{ method: "PUT", path: "/api/access/api-tools/tool_lab", body: { name: "Lab results" } }]);
});

it("shows the server's refusal inside the dialog and keeps it open", async () => {
  server.tools = [row("mcp:crm", "crm", { registered: false })];
  await show();
  await click(named("Add crm"));
  server.refusal = { status: 409, message: "This is more than a clinic can hold (100).", body: { code: "limit_reached" } };
  await click(named("Add", document.querySelector("[role=dialog]")!));
  expect(document.querySelector("[role=dialog] [role=alert]")!.textContent).toBe("This is more than a clinic can hold (100).");
  expect(line("mcp:crm")!.textContent).not.toContain("Remove");
});

it("Remove waits for a confirm, then sends DELETE; Cancel sends nothing; a refusal reads in the section", async () => {
  server.tools = [row("tool_lab", "Lab results")];
  await show();
  await click(named("Remove Lab results"));
  expect(document.body.textContent).toContain("Stop checking Lab results by role?");
  await click(named("Cancel"));
  expect(writes()).toEqual([]);
  await click(named("Remove Lab results"));
  server.refusal = { status: 404, message: "No such API tool here." };
  await click(named("Remove", document.querySelector("[role=dialog], [role=alertdialog]")!));
  expect(host.querySelector("[role=alert]")!.textContent).toBe("No such API tool here.");
  await click(named("Remove Lab results"));
  await click(named("Remove", document.querySelector("[role=dialog], [role=alertdialog]")!));
  expect(writes().at(-1)).toEqual({ method: "DELETE", path: "/api/access/api-tools/tool_lab", body: undefined });
  expect(line("tool_lab")).toBeNull();
});

it("shows no Add or Remove to someone without data-sources.edit, and says so when the list can't be read", async () => {
  signIn("staff");
  server.tools = [row("tool_lab", "Lab results"), row("mcp:crm", "crm", { registered: false })];
  await show();
  expect(line("tool_lab")).not.toBeNull();
  expect(host.querySelectorAll("button")).toHaveLength(0);
  server.fail = true;
  await show();
  flushSync(() => root.unmount());
  root = createRoot(host);
  await show();
  expect(host.querySelector("[role=alert]")!.textContent).toContain("Couldn't load permissions.");
});

it("reads right to left in Arabic with the Arabic words and labels", async () => {
  setLocale("ar");
  document.documentElement.dir = "rtl";
  server.tools = [row("mcp:lab", "Lab results", { auto: true, present: false })];
  await show();
  expect(host.querySelector("h3")!.textContent).toBe("واجهات برمجية تُفحص حسب الدور");
  expect(line("mcp:lab")!.textContent).toContain("لم تعد موجودة: ما زالت محجوبة");
  expect(host.querySelector("bdi")!.getAttribute("dir"), "names keep their own direction").toBe("auto");
  document.documentElement.dir = "ltr";
});

it("a registered tool is an api-tool row in the role's table and the person's", async () => {
  const items = { ...ITEMS, "api-tool": [{ id: "mcp:lab", name: "Lab results", department: "" }] };
  const catalog = { ...CATALOG, areas: [...CATALOG.areas, { id: "clinic-data", labelKey: "permissions.area.clinic-data", group: "clinic-data", actions: ["use" as const], scopes: ["all" as const], items: { use: ["api-tool" as const] } }] };
  const all = [...boxes(), { area: "clinic-data", action: "use" as const, state: "none" as const, effective: false, sources: [], mayChange: true },
    { area: "clinic-data", action: "use" as const, item: "api-tool:mcp:lab", state: "none" as const, effective: false, sources: [], mayChange: true }];
  const changes: unknown[] = [];
  for (const mode of ["role", "person"] as const) {
    flushSync(() => root.render(createElement(PermissionTable, { catalog, boxes: all, items, mode, subject: "Nurse", drafts: new Map(), onChange: (...args: unknown[]) => changes.push(args), onAudience: vi.fn() })));
    await settle();
    const area = host.querySelector('button[aria-label="Clinic data"]')!;
    if (area.getAttribute("aria-expanded") === "false") await click(area);
    expect(host.querySelector(`[data-box="${boxKey({ area: "clinic-data", item: "api-tool:mcp:lab", action: "use" })}"]`), `${mode}: the api-tool row has a box`).not.toBeNull();
    expect(host.textContent).toContain("Lab results");
  }
});
