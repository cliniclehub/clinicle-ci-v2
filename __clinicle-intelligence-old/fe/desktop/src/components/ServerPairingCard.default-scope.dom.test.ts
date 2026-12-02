// @vitest-environment happy-dom
// Spec D test 27: a new pairing code is for chat and approvals only unless the admin chooses more.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";

const server = vi.hoisted(() => ({ posts: [] as unknown[] }));
vi.mock("@/state/store", () => ({
  api: async (path: string, init?: RequestInit) => {
    if (path === "/api/auth/pairing") {
      server.posts.push(JSON.parse(String(init?.body)));
      return { code: "ABCD-EFGH", expiresAt: Date.now() + 600_000, url: "http://x/pair" };
    }
    if (path === "/api/config") return { computerName: "Studio" };
    return { sessions: [], current: null };
  },
}));
vi.mock("../lib/session", async (original) => ({
  ...await original<typeof import("../lib/session")>(),
  readSessionState: async () => ({ kind: "loopback" }),
}));
const { ServerPairingCard } = await import("./ServerPairingCard");

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  setLocale("en");
  server.posts.length = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

it("defaults the scope to chat and approvals only, and an admin who picks more sends both scopes", async () => {
  flushSync(() => root.render(createElement(ServerPairingCard)));
  await vi.waitFor(() => expect(host.querySelector("[data-phone-pairing-action]")).not.toBeNull());
  const select = host.querySelector<HTMLSelectElement>("select")!;
  expect(select.value).toBe("client");
  host.querySelector<HTMLElement>("[data-phone-pairing-action]")!.click();
  await vi.waitFor(() => expect(server.posts).toHaveLength(1));
  expect(server.posts[0]).toEqual({ scopes: ["client"] });

  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, "admin");
  select.dispatchEvent(new Event("change", { bubbles: true }));
  host.querySelector<HTMLElement>("[data-phone-pairing-action]")!.click();
  await vi.waitFor(() => expect(server.posts).toHaveLength(2));
  expect(server.posts[1]).toEqual({ scopes: ["admin", "client"] });
});
