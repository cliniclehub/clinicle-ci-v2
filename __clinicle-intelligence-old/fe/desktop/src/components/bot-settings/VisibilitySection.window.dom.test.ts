// @vitest-environment happy-dom
// D2: the "who can see this bot" choice is a browser-window rule today (window.ogb unset); a clinic account is offered it
// in any window, the desktop app's included, as an admin. AdminOnly leaves a clinic account's non-admin no note.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";

vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  useStore: () => ({ state: { config: { shared: true } }, dispatch: () => undefined }),
}));
const { seedViewer } = await import("@/lib/viewer");
const { useChoosesVisibility } = await import("./VisibilitySection");
const { AdminOnly } = await import("../AdminOnly");

const clinic = { shared: true, approvalDefault: "ask", approvalCeiling: "auto", ownerSet: true };
const signIn = (role: "admin" | "staff") => seedViewer({
  kind: "session", id: "s", label: "", scopes: role === "staff" ? ["client"] : ["admin", "client"], expiresAt: 0,
  person: { id: "u_ada", email: "ada@clinic.example", name: "Ada", role, heads: [], departments: [] }, clinic,
} as never);

let host: HTMLDivElement;
let root: Root;
const seen: boolean[] = [];
const Probe = () => { seen.push(useChoosesVisibility()); return null; };
const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

beforeEach(() => {
  setLocale("en");
  seen.length = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  delete (window as { ogb?: unknown }).ogb;
});

it("offers a clinic admin the visibility choice in the desktop window too, and a loopback owner there still not", async () => {
  (window as { ogb?: unknown }).ogb = {};
  signIn("admin");
  flushSync(() => root.render(createElement(Probe)));
  await settle();
  expect(seen.at(-1)).toBe(true);
  seedViewer({ kind: "loopback" });
  await settle();
  expect(seen.at(-1)).toBe(false);
});

it("never offers it to staff, in a browser or in the desktop window", async () => {
  signIn("staff");
  flushSync(() => root.render(createElement(Probe)));
  await settle();
  expect(seen.at(-1)).toBe(false);
  (window as { ogb?: unknown }).ogb = {};
  flushSync(() => root.render(createElement("div", null, createElement(Probe))));
  await settle();
  expect(seen.at(-1)).toBe(false);
});

it("AdminOnly shows a clinic account's staff nothing at all, and a pairing code's non-admin the note", async () => {
  signIn("staff");
  flushSync(() => root.render(createElement(AdminOnly, null, createElement("b", null, "controls"))));
  await settle();
  expect(host.textContent).toBe("");
  seedViewer({ kind: "session", id: "s", label: "", scopes: ["client"], expiresAt: 0 });
  await settle();
  expect(host.querySelector("[data-admin-only]")).not.toBeNull();
  signIn("admin");
  await settle();
  expect(host.textContent).toBe("controls");
});
