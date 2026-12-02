// @vitest-environment happy-dom
// Spec C-4 test 45: Settings → Account → "What you can do" for a clinic account: the counts from /api/access/me, what an admin gave
// them, and See all, the read-only table.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { boxes, CATALOG, personAccess } from "./test-fixtures";

const server = vi.hoisted(() => ({ calls: [] as string[], refuse: false }));
vi.mock("@/state/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/api")>();
  return {
    ...actual,
    api: vi.fn(async (path: string, init?: RequestInit) => {
      server.calls.push(`${init?.method ?? "GET"} ${path}`);
      if (path === "/api/access/catalog") return CATALOG;
      if (path === "/api/access/me") {
        if (server.refuse) throw new actual.ApiError("Permissions can't be read right now.", 503);
        const mine = { mayChange: false, code: "access_self" };
        return personAccess({ editable: false, readOnlyReason: "self", boxes: boxes({
          "bots.use@bot:b_ana": { state: "role", effective: true, sources: [{ kind: "role", roleId: "r_nurse", name: "Nurse", scope: "all" }], ...mine },
          "bots.edit": { state: "personal-add", effective: true, personal: { by: "Omar", at: Date.UTC(2026, 10, 29, 12) }, ...mine },
        }) });
      }
      return {};
    }),
  };
});

const { YourPermissionsGroup } = await import("./YourPermissionsGroup");

let host: HTMLDivElement;
let root: Root;
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const show = async () => { flushSync(() => root.render(createElement(YourPermissionsGroup))); await settle(); };
const button = (label: string) => [...host.querySelectorAll("button")].find((one) => one.textContent?.trim() === label);

beforeEach(() => {
  setLocale("en");
  server.calls.length = 0;
  server.refuse = false;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { flushSync(() => root.unmount()); host.remove(); });

it("shows what the account can do, what an admin gave them, and nothing to change", async () => {
  await show();
  expect(host.textContent).toContain("What you can do");
  expect(host.textContent).toContain("Your permissions come from your roles and from changes an admin made for you. Ask an admin to change them.");
  expect(host.textContent).toMatch(/Bots they can use\s*1/);
  expect(host.textContent).toContain(`Given to you only, by Omar on ${new Date(Date.UTC(2026, 10, 29, 12)).toLocaleDateString("en")}.`);
  expect(host.querySelector("table")).toBeNull();
  expect(server.calls.filter((call) => !call.startsWith("GET"))).toEqual([]);
});

it("See all opens the table, read-only: no bar, and a pop-up with no buttons", async () => {
  await show();
  (button("See all") as HTMLElement).click();
  await settle();
  expect(host.querySelector("table")).not.toBeNull();
  expect(host.querySelector("[data-access-bar]")).toBeNull();
  (host.querySelector('[data-box="bots||edit"]') as HTMLElement).click();
  await settle();
  expect(host.querySelector("[data-access-popover]")!.querySelectorAll("button")).toHaveLength(0);
  (button("Hide") as HTMLElement).click();
  await settle();
  expect(host.querySelector("table")).toBeNull();
});

it("says so, with Try again, when it can't be read", async () => {
  server.refuse = true;
  await show();
  expect(host.querySelector("[role=alert]")!.textContent).toContain("Couldn't load permissions.");
  server.refuse = false;
  (button("Try again") as HTMLElement).click();
  await settle();
  expect(host.textContent).toContain("What you can do");
});
