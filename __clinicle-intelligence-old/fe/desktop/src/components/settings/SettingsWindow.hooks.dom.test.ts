// @vitest-environment happy-dom
// The Settings window keeps one order of hooks whichever page it shows: moving to People, which may grow the window for
// a person's Permissions (spec §C-3.14), and from People to a wide page, re-renders the same window.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { AppSettingsSection } from "@/state/store";

const fixture = vi.hoisted(() => ({ section: "data" as AppSettingsSection, dispatch: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  api: vi.fn(() => new Promise(() => {})),
  useStore: () => ({ state: { appSettingsSection: fixture.section, appSettingsPhonePairing: 0, appSettingsCloudLink: 0, instances: [], bots: [], config: {}, activeView: "chat" }, dispatch: fixture.dispatch }),
}));
vi.mock("@/state/api", async (importOriginal) => ({ ...await importOriginal<typeof import("@/state/api")>(), api: vi.fn(() => new Promise(() => {})) }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => true, setAdvancedMode: vi.fn() }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("@/lib/analytics", () => ({ analyticsEnabled: () => false, setAnalyticsEnabled: vi.fn(), track: vi.fn() }));
vi.mock("../DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({ capabilities: { host: { platform: "darwin" } } }), windowFramed: () => false }));

const { seedViewer } = await import("@/lib/viewer");
const { SettingsModal } = await import("../SettingsModal");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let errors: string[] = [];
beforeEach(() => {
  setLocale("en");
  errors = [];
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(" ")); });
  vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
  seedViewer({ kind: "session", id: "s", label: "", scopes: ["admin", "client"], expiresAt: 0,
    person: { id: "u_ada", email: "ada@clinic.example", name: "Ada", role: "admin", heads: [], departments: [] }, clinic: { shared: true, approvalDefault: "ask", approvalCeiling: "auto", ownerSet: true } } as never);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("moves from another page to People and on to Roles without changing its hooks", () => {
  for (const section of ["data", "people", "roles", "people"] as AppSettingsSection[]) {
    fixture.section = section;
    act(() => root.render(createElement(SettingsModal)));
    expect([section, document.querySelector("[data-settings-page-open]")?.getAttribute("data-settings-page-open")]).toEqual([section, section]);
  }
  expect(errors.filter((line) => /order of Hooks|Rendered (?:more|fewer) hooks/.test(line))).toEqual([]);
});
