// @vitest-environment happy-dom
// Spec D test 21: Clinicle support's (the platform admin's) session gets the platform page and never the app: its chunk
// is never imported and no request reaches a route only the app reads. Anyone else gets the app, seeded with who they are.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ appImports: 0, session: {} as unknown, requests: [] as string[] }));
vi.mock("./App", () => {
  fixture.appImports += 1;
  return { default: () => "the app" };
});

beforeEach(() => {
  vi.resetModules();
  fixture.appImports = 0;
  fixture.requests = [];
  document.body.innerHTML = '<div id="root"></div>';
  history.replaceState(null, "", "/");
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input);
    fixture.requests.push(path);
    if (path === "/api/auth/session") return new Response(JSON.stringify(fixture.session), { status: 200 });
    return new Response("{}", { status: 404 });
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

const shown = async (text: string) => {
  await import("./main");
  await vi.waitFor(() => expect(document.getElementById("root")!.textContent).toContain(text), { timeout: 5_000 });
};

it("gives a platform session the platform page; the app is never imported and nothing asks for its routes", async () => {
  fixture.session = {
    kind: "session", id: "s", label: "Chrome", scopes: ["client"], expiresAt: 1, email: "support@clinicle.example", role: "platform", platform: true,
    clinic: { shared: true, approvalDefault: "ask", approvalCeiling: "auto", ownerSet: true },
  };
  await shown("Clinicle support");
  expect(document.getElementById("root")!.textContent).toContain("support@clinicle.example");
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(fixture.appImports).toBe(0);
  expect(fixture.requests.filter((path) => /^\/api\/(bots|threads\/|events|config)/.test(path))).toEqual([]);
  expect(fixture.requests.filter((path) => path === "/api/auth/session")).toHaveLength(1);
});

it("gives anyone else the app, with the viewer seeded from the one session read", async () => {
  fixture.session = {
    kind: "session", id: "s", label: "Chrome", scopes: ["admin", "client"], expiresAt: 1, email: "ada@clinic.example", role: "admin",
    person: { id: "u_ada", email: "ada@clinic.example", name: "Ada", role: "admin", heads: [], departments: [] },
    clinic: { shared: true, approvalDefault: "ask", approvalCeiling: "auto", ownerSet: true },
  };
  await shown("the app");
  expect(fixture.appImports).toBe(1);
  const { currentViewer } = await import("./lib/viewer");
  expect(currentViewer()).toMatchObject({ kind: "person", person: { role: "admin" } });
  expect(fixture.requests.filter((path) => path === "/api/auth/session")).toHaveLength(1);
});
