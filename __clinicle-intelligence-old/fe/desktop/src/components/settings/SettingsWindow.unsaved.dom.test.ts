// @vitest-environment happy-dom
// Leaving Settings with unsaved permission drafts (Roles, a person's Permissions page): the sidebar and the close buttons ask
// first ("Leave without saving?"); Stay keeps the draft, Leave goes; with nothing unsaved nothing is asked.
import { act, createElement, useState, type FunctionComponent } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { AppSettingsSection } from "@/state/store";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  api: vi.fn(() => new Promise(() => {})),
  useStore: () => ({ state: { appSettingsSection: "data" as AppSettingsSection, appSettingsPhonePairing: 0, appSettingsCloudLink: 0, instances: [], bots: [], config: {}, activeView: "chat" }, dispatch: fixture.dispatch }),
}));
vi.mock("@/state/api", async (importOriginal) => ({ ...await importOriginal<typeof import("@/state/api")>(), api: vi.fn(() => new Promise(() => {})) }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => true, setAdvancedMode: vi.fn() }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("@/lib/analytics", () => ({ analyticsEnabled: () => false, setAnalyticsEnabled: vi.fn(), track: vi.fn() }));
vi.mock("../DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({ capabilities: { host: { platform: "darwin" } } }), windowFramed: () => false }));

const { seedViewer } = await import("@/lib/viewer");
const { SettingsModal } = await import("../SettingsModal");
const { useUnsavedDrafts } = await import("./unsaved-drafts");
const { ConfirmDialog } = await import("../ConfirmDialog");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
/** Stands in for a permission page that holds drafts. */
const Drafts: FunctionComponent<{ count: number }> = ({ count }) => { useUnsavedDrafts(count); return null; };
/** A page with drafts that is asking its own "Leave without saving?" (Roles when another role is clicked). */
const PageAsks: FunctionComponent = () => {
  useUnsavedDrafts(1);
  const [open, setOpen] = useState(true);
  return createElement(ConfirmDialog, { open, title: "The page's own question", body: "", confirmLabel: "Leave", cancelLabel: "Stay", onCancel: () => setOpen(false), onConfirm: () => {} });
};
const escape = () => act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
const closes = () => fixture.dispatch.mock.calls.filter(([action]) => action.type === "toggleAppSettings" && action.open === false);
const question = () => document.body.textContent?.includes("Leave without saving?") === true;
const press = (selector: string) => act(() => { document.querySelector<HTMLElement>(selector)!.click(); });
const pressText = (label: string) => act(() => { [...document.querySelectorAll("button")].find((one) => one.textContent?.trim() === label)!.click(); });
const mount = (count: number) => act(() => root.render(createElement("div", null, createElement(SettingsModal), createElement(Drafts, { count }))));

beforeEach(() => {
  setLocale("en");
  fixture.dispatch.mockClear();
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

it("closing Settings with a draft asks first; Stay keeps everything, Leave closes", () => {
  mount(2);
  press("[aria-label='Close settings']");
  expect(question()).toBe(true);
  expect(document.body.textContent).toContain("2 changes will be lost.");
  expect(closes()).toHaveLength(0);
  pressText("Stay");
  expect(question()).toBe(false);
  expect(closes()).toHaveLength(0);
  expect(document.querySelector("[data-settings-page-open]")).not.toBeNull();
  press("[aria-label='Close settings']");
  pressText("Leave");
  expect(closes()).toHaveLength(1);
});

it("another page in the sidebar asks first, and Leave goes there", () => {
  mount(1);
  press("[data-settings-page='people']");
  expect(question()).toBe(true);
  expect(fixture.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ section: "people" }));
  pressText("Leave");
  expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "toggleAppSettings", open: true, section: "people" }));
});

it("with nothing unsaved, nothing is asked", () => {
  mount(0);
  press("[aria-label='Close settings']");
  expect(question()).toBe(false);
  expect(closes()).toHaveLength(1);
});

it("a page that unmounts takes its drafts with it", () => {
  mount(3);
  act(() => root.render(createElement(SettingsModal)));
  press("[aria-label='Close settings']");
  expect(closes()).toHaveLength(1);
});

it("Escape on a page's own question answers Stay there and asks nothing more", () => {
  act(() => root.render(createElement("div", null, createElement(SettingsModal), createElement(PageAsks))));
  expect(document.body.textContent).toContain("The page's own question");
  escape();
  expect(document.body.textContent).not.toContain("The page's own question");
  expect(question()).toBe(false);
  expect(closes()).toHaveLength(0);
});

it("Escape with a draft asks first, and Escape again stays", () => {
  mount(1);
  escape();
  expect(question()).toBe(true);
  escape();
  expect(question()).toBe(false);
  expect(closes()).toHaveLength(0);
});

it("the page already open in the sidebar is not a leave, so nothing is asked", () => {
  mount(2);
  press("[data-settings-page='data']");
  expect(question()).toBe(false);
  expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "toggleAppSettings", open: true, section: "data" }));
});
