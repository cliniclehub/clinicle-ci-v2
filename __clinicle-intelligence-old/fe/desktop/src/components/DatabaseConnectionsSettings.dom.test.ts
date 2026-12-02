// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CHECKS = [
  { id: "network", status: "pass", detail: "127.0.0.1:51433 accepts connections." },
  { id: "login", status: "pass", detail: "Signed in as clinic_reader." },
  { id: "tls", status: "warn", detail: "Encrypted, but the server certificate is not verified (Trust any)." },
  { id: "database", status: "pass", detail: "Connected to ClinicDemo." },
  { id: "metadata", status: "pass", detail: "4 views or tables are visible to this login." },
  { id: "read_only", status: "pass", detail: "No database-wide write, DDL or EXECUTE permission." },
  { id: "approved_views", status: "skip", detail: "No approved mapping set names a view on this connection yet." },
  { id: "query", status: "pass", detail: "A read-only query runs." },
];

const server = vi.hoisted(() => ({
  connections: [] as Array<Record<string, unknown>>,
  sent: [] as Array<{ path: string; method: string; body?: Record<string, unknown> }>,
  removeRefusal: null as string | null,
  notMigrated: [] as string[],
}));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  const view = (input: Record<string, unknown>, before?: Record<string, unknown>) => {
    const { password: _password, timeoutSeconds, ...rest } = input;
    return {
      id: "sc_1", displayName: (rest.displayName as string) || (before?.displayName as string) || (rest.name as string) || (before?.name as string), hasPassword: true,
      disabled: false, usedBy: { mappingSets: 0, snapshots: 0, bots: 0 }, ...before, ...rest, timeoutSeconds: timeoutSeconds ?? before?.timeoutSeconds,
    };
  };
  return {
    ...original,
    api: vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      server.sent.push({ path, method, ...(body ? { body } : {}) });
      const named = /^\/api\/sqlserver-connections\/([^/]+)(?:\/(\w+))?$/.exec(path);
      if (path === "/api/sqlserver-connections" && method === "GET") return { connections: server.connections, ...(server.notMigrated.length ? { notMigrated: server.notMigrated } : {}) };
      if (path === "/api/sqlserver-connections" && method === "POST") {
        const connection = view(body!);
        server.connections = [...server.connections, connection];
        return { connection };
      }
      const index = server.connections.findIndex((c) => c.name === named?.[1]);
      if (named && !named[2] && method === "PUT") {
        server.connections[index] = view({ ...body!, name: named[1] }, server.connections[index]);
        return { connection: server.connections[index] };
      }
      if (named?.[2] === "checks") return { ok: true, checks: CHECKS };
      if (named?.[2] === "schema") return { ok: true, total: 2, views: 1, objects: [{ name: "dbo.ci_visits", type: "view", columns: [{ name: "visit_id", type: "int" }, { name: "clinic", type: "nvarchar" }] }, { name: "dbo.ci_clinics", type: "view", columns: [{ name: "clinic_id", type: "int" }] }] };
      if (named?.[2] === "disable" || named?.[2] === "enable") {
        server.connections[index] = { ...server.connections[index], disabled: named[2] === "disable" };
        return { connection: server.connections[index] };
      }
      if (method === "DELETE") {
        if (server.removeRefusal) throw new Error(server.removeRefusal);
        server.connections = server.connections.filter((c) => c.name !== named?.[1]);
        return { removed: named?.[1] };
      }
      throw new Error(`unexpected ${method} ${path}`);
    }),
  };
});

const { DatabaseConnectionsSettings } = await import("./DatabaseConnectionsSettings");

let host: HTMLElement;
let root: Root;
const flush = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
const button = (text: string, within: ParentNode = host) => [...within.querySelectorAll("button")].find((b) => b.textContent?.trim() === text)!;
function type(key: string, value: string) {
  const input = host.querySelector<HTMLInputElement>(`[data-database-field=${key}]`)!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  act(() => { input.dispatchEvent(new Event("input", { bubbles: true })); });
}
async function reload() {
  act(() => root.render(createElement("div")));
  act(() => root.render(createElement(DatabaseConnectionsSettings)));
  await flush();
}
const saved = (extra: Record<string, unknown> = {}) => ({
  id: "sc_1", name: "clinic", displayName: "Clinic demo", server: "127.0.0.1", port: 51433, database: "ClinicDemo", user: "clinic_reader", hasPassword: true,
  encrypt: true, trustServerCertificate: true, maxRows: 500, timeoutSeconds: 30, disabled: false, usedBy: { mappingSets: 0, snapshots: 0, bots: 0 }, ...extra,
});

beforeEach(async () => {
  server.connections = [];
  server.sent = [];
  server.removeRefusal = null;
  server.notMigrated = [];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(createElement(DatabaseConnectionsSettings)));
  await flush();
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe("Settings → Databases", () => {
  it("adds a connection with V1's defaults, then runs the eight checks and shows them in plain words", async () => {
    expect(host.textContent).toContain("No database is connected yet");
    act(() => button("Add connection").click());
    expect(host.querySelector<HTMLInputElement>("[data-database-field=maxRows]")!.value).toBe("500");
    expect(host.querySelector<HTMLInputElement>("[data-database-field=timeout]")!.value).toBe("30");
    expect(host.querySelector("[data-database-switch=encrypt]")!.getAttribute("aria-checked")).toBe("true");
    type("name", "Clinic");
    type("server", "127.0.0.1");
    type("port", "51433");
    type("database", "ClinicDemo");
    type("user", "clinic_reader");
    expect(button("Save and test").disabled).toBe(true);
    type("password", "s3cret");
    act(() => (host.querySelector("[data-database-switch=trust]") as HTMLButtonElement).click());
    act(() => button("Save and test").click());
    await flush();
    const posted = server.sent.find((call) => call.method === "POST" && call.path === "/api/sqlserver-connections")!;
    expect(posted.body).toEqual({ name: "clinic", displayName: "", server: "127.0.0.1", port: 51433, database: "ClinicDemo", user: "clinic_reader", password: "s3cret",
      encrypt: true, trustServerCertificate: true, maxRows: 500, timeoutSeconds: 30, tier: "general" });
    expect(server.sent.some((call) => call.path === "/api/sqlserver-connections/clinic/checks")).toBe(true);
    const row = host.querySelector("[data-database-connection=clinic]")!;
    expect(row.textContent).toContain("clinic_reader @ 127.0.0.1:51433 / ClinicDemo");
    expect(row.textContent).toContain("sqlserver://clinic");
    expect(row.textContent).toContain("Up to 500 rows · 30 s timeout");
    expect(row.textContent).toContain("Passed, with warnings.");
    expect(row.querySelectorAll("[data-database-check]")).toHaveLength(8);
    expect(row.querySelector("[data-database-check=read_only]")!.textContent).toContain("Read-only login · Passed");
    expect(row.querySelector("[data-database-check=tls]")!.textContent).toContain("Encryption · Warning");
    expect(row.querySelector("[data-database-check=approved_views]")!.textContent).toContain("Not checked");
    expect(host.textContent).not.toContain("s3cret");
  });

  it("warns that a password looks like an ordinary word, and still saves it", async () => {
    const note = () => host.querySelector("[data-ordinary-word]");
    act(() => button("Add connection").click());
    type("name", "Clinic");
    type("server", "127.0.0.1");
    type("database", "ClinicDemo");
    type("user", "clinic_reader");
    type("password", "s3cret");
    expect(note()).toBeNull();
    type("password", "Marigold");
    expect(note()!.textContent).toContain("looks like an ordinary word");
    expect(note()!.textContent).not.toContain("Marigold");
    expect(button("Save and test").disabled).toBe(false);
    act(() => button("Save and test").click());
    await flush();
    expect(server.sent.find((call) => call.method === "POST" && call.path === "/api/sqlserver-connections")!.body).toMatchObject({ password: "Marigold" });
  });

  it("offers General, Finance and Restricted (personal) with a line each, General first, and sends the choice as tier on create", async () => {
    act(() => button("Add connection").click());
    const radios = [...host.querySelectorAll<HTMLInputElement>("[data-database-tier]")];
    expect(radios.map((radio) => radio.dataset.databaseTier)).toEqual(["general", "finance", "restricted"]);
    expect(radios.map((radio) => radio.checked)).toEqual([true, false, false]);
    const group = host.querySelector("[data-database-tiers]")!;
    expect(group.textContent).toContain("General");
    expect(group.textContent).toContain("Finance");
    expect(group.textContent).toContain("Restricted (personal)");
    expect(group.textContent).toContain("Finance and restricted data are only for people in the bot's department");
    type("name", "erp");
    type("server", "10.0.0.5");
    type("database", "ERP");
    type("user", "reader");
    type("password", "pw");
    act(() => radios[1]!.click());
    expect(host.querySelector<HTMLInputElement>("[data-database-tier=finance]")!.checked).toBe(true);
    act(() => button("Save and test").click());
    await flush();
    expect(server.sent.find((call) => call.method === "POST" && call.path === "/api/sqlserver-connections")!.body).toMatchObject({ name: "erp", tier: "finance" });
  });

  it("shows each connection's tier as a small badge, and edits start from the saved tier", async () => {
    server.connections = [saved({ tier: "general" }), saved({ id: "sc_2", name: "erp", displayName: "ERP", tier: "finance" }), saved({ id: "sc_3", name: "hr", displayName: "HR", tier: "restricted" })];
    await reload();
    const badge = (name: string) => host.querySelector(`[data-database-connection=${name}] [data-database-tier-badge]`)!;
    expect(badge("clinic").textContent).toBe("General");
    expect(badge("erp").textContent).toBe("Finance");
    expect(badge("hr").textContent).toBe("Restricted (personal)");
    expect(badge("erp").getAttribute("data-database-tier-badge")).toBe("finance");
    act(() => button("Edit", host.querySelector("[data-database-connection=hr]")!).click());
    expect(host.querySelector<HTMLInputElement>("[data-database-tier=restricted]")!.checked).toBe(true);
    act(() => host.querySelector<HTMLInputElement>("[data-database-tier=finance]")!.click());
    act(() => button("Save and test").click());
    await flush();
    const put = server.sent.find((call) => call.method === "PUT")!;
    expect(put.path).toBe("/api/sqlserver-connections/hr");
    expect(put.body).toMatchObject({ tier: "finance" });
  });

  it("a connection from a server that sends no tier shows no badge, and a save sends a tier only when the admin picked one", async () => {
    server.connections = [saved()];
    await reload();
    expect(host.querySelector("[data-database-tier-badge]")).toBeNull();
    act(() => button("Edit").click());
    act(() => button("Save and test").click());
    await flush();
    expect(server.sent.find((call) => call.method === "PUT")!.body).not.toHaveProperty("tier");
    server.sent = [];
    act(() => button("Edit").click());
    act(() => host.querySelector<HTMLInputElement>("[data-database-tier=restricted]")!.click());
    act(() => button("Save and test").click());
    await flush();
    expect(server.sent.find((call) => call.method === "PUT")!.body).toMatchObject({ tier: "restricted" });
  });

  it("reads the schema", async () => {
    server.connections = [saved()];
    await reload();
    act(() => button("Read the schema").click());
    await flush();
    const schema = host.querySelector("[data-database-schema=ok]")!;
    expect(schema.textContent).toContain("This login can read 2 tables and views (1 views).");
    expect(schema.textContent).toContain("dbo.ci_visits (2), dbo.ci_clinics (1)");
  });

  it("edits the limits and encryption without retyping the password, and sends none so the saved one stays", async () => {
    server.connections = [saved()];
    await reload();
    act(() => button("Edit").click());
    expect(host.querySelector<HTMLInputElement>("[data-database-field=name]")!.disabled).toBe(true);
    expect(host.querySelector<HTMLInputElement>("[data-database-field=password]")!.value).toBe("");
    expect(host.querySelector<HTMLInputElement>("[data-database-field=displayName]")!.value).toBe("Clinic demo");
    type("maxRows", "5001");
    act(() => button("Save and test").click());
    await flush();
    expect(host.textContent).toContain("The row limit is a number from 1 to 5000.");
    type("maxRows", "2000");
    type("timeout", "60");
    act(() => button("Save and test").click());
    await flush();
    const put = server.sent.find((call) => call.method === "PUT")!;
    expect(put.path).toBe("/api/sqlserver-connections/clinic");
    expect(put.body).toEqual({ displayName: "Clinic demo", server: "127.0.0.1", port: 51433, database: "ClinicDemo", user: "clinic_reader",
      encrypt: true, trustServerCertificate: true, maxRows: 2000, timeoutSeconds: 60 });
    expect(host.querySelector("[data-database-connection=clinic]")!.textContent).toContain("Up to 2000 rows · 60 s timeout");
  });

  it("turns a connection off and on, and says what that does", async () => {
    server.connections = [saved()];
    await reload();
    act(() => button("Turn off").click());
    await flush();
    const row = host.querySelector("[data-database-connection=clinic]")!;
    expect(server.sent.some((call) => call.method === "POST" && call.path === "/api/sqlserver-connections/clinic/disable")).toBe(true);
    expect(row.textContent).toContain("Off");
    expect(row.querySelector("[data-database-note=off]")!.textContent).toMatch(/no agent can load or query it/);
    expect(button("Test", row)).toBeUndefined();
    act(() => button("Turn on", row).click());
    await flush();
    expect(server.sent.some((call) => call.path === "/api/sqlserver-connections/clinic/enable")).toBe(true);
  });

  it("asks before removing an unused connection, and offers only Turn off for one Bot Builder uses", async () => {
    server.connections = [saved(), saved({ id: "sc_2", name: "reporting", displayName: "Reporting", usedBy: { mappingSets: 1, snapshots: 0, bots: 2 } })];
    await reload();
    const used = host.querySelector("[data-database-connection=reporting]")!;
    expect(button("Remove", used)).toBeUndefined();
    expect(used.querySelector("[data-database-note=in-use]")!.textContent).toMatch(/Turn it off instead/);
    act(() => button("Remove").click());
    expect(server.sent.some((call) => call.method === "DELETE")).toBe(false);
    act(() => button("Remove connection").click());
    await flush();
    expect(server.sent.find((call) => call.method === "DELETE")?.path).toBe("/api/sqlserver-connections/clinic");
    expect(host.querySelector("[data-database-connection=clinic]")).toBeNull();
  });

  it("shows a connection without a stored password, and the old connections that could not move", async () => {
    server.connections = [saved({ hasPassword: false, encrypt: false })];
    server.notMigrated = ["broken"];
    await reload();
    const row = host.querySelector("[data-database-connection=clinic]")!;
    expect(row.textContent).toContain("No password saved");
    expect(row.textContent).toContain("Not encrypted");
    expect(row.textContent).not.toContain("Self-signed certificate trusted");
    expect(host.textContent).toContain("couldn't move here, so agents can't use them yet: broken.");
  });
});
