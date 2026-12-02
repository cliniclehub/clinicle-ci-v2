// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PlatformOverview } from "./api";
import { setLocale } from "@/lib/i18n";
import { groupManagersPath } from "../../../../../be/ai/shared/group-managers";

const fixture = vi.hoisted(() => ({ sent: [] as Array<{ method: string; path: string; body?: unknown }>, changed: 0 }));

// A Team Cloud's admin (not a clinic server): the group managers editor is offered there.
vi.mock("@/lib/viewer", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/viewer")>(), useViewer: () => ({ kind: "other", admin: true }) }));

vi.mock("@/state/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/api")>();
  class ApiError extends Error {
    status: number;
    body?: Record<string, unknown>;
    constructor(message: string, status: number, body?: Record<string, unknown>) { super(message); this.status = status; this.body = body; }
  }
  return {
    ...actual,
    ApiError,
    api: async (path: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      fixture.sent.push({ method, path, ...(body ? { body } : {}) });
      if (method === "GET" && path === groupManagersPath("team_ph")) return { managers: [], eligibleMembers: ["dana@clinic.test"] };
      if (typeof body?.name === "string" && body.name.toLowerCase() === "pharmacy" && method === "POST") {
        throw new ApiError("There is already a team called Pharmacy.", 409, { error: "There is already a team called Pharmacy." });
      }
      return { id: "team_new", ...body };
    },
  };
});

const { TeamsTab } = await import("./ResourceTabs");

const overview: PlatformOverview = {
  workspaceId: "ws", bots: [], spaces: [], connectors: [], mappingSets: [], tools: [], libraries: [],
  teams: [
    { id: "team_ph", name: "Pharmacy", members: ["dana@clinic.test"], description: "Dispensing and stock", color: "teal" },
    { id: "team_lab", name: "Lab", members: [], description: "", color: null },
  ],
  people: [{ key: "k-dana", email: "dana@clinic.test", name: "Dana Haddad", admin: false }],
};

let host: HTMLDivElement;
let root: Root;
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const find = <T extends HTMLElement = HTMLElement>(id: string) => host.querySelector<T>(`[data-testid="${id}"]`);
const byText = (text: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === text);
const click = async (element: HTMLElement | null | undefined) => { flushSync(() => element!.click()); await settle(); };
const type = async (element: HTMLElement | null, value: string) => {
  const input = element as HTMLInputElement | HTMLSelectElement;
  const prototype = input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(input, value);
  flushSync(() => input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? "change" : "input", { bubbles: true })));
  await settle();
};
const swatchOf = (scope: ParentNode | null) => scope?.querySelector<HTMLElement>("[data-swatch]") ?? null;

beforeEach(() => {
  setLocale("en");
  Object.assign(fixture, { sent: [], changed: 0 });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  flushSync(() => root.render(createElement(TeamsTab, { overview, onChanged: () => { fixture.changed++; } })));
});
afterEach(() => { flushSync(() => root.unmount()); host.remove(); });

// V1's Teams tab, named Access groups in V2 so it reads apart from departments.
describe("the Access groups tab", () => {
  it("names V1's teams access groups", () => {
    expect(host.querySelector("h3")?.textContent).toBe("Access groups");
    expect(byText("Add access group")).toBeDefined();
  });

  it("shows each team's colour as an identity swatch, its description and its members", () => {
    const pharmacy = find("team-team_ph");
    expect(swatchOf(pharmacy)?.style.background).toBe("var(--identity-teal)");
    expect(pharmacy?.textContent).toContain("Dispensing and stock");
    expect(pharmacy?.textContent).toContain("dana@clinic.test");
    const lab = find("team-team_lab");
    expect(swatchOf(lab)).toBeNull();
    expect(lab?.textContent).toContain("No members");
  });

  it("offers no color and every group color in the app's select", () => {
    const select = find<HTMLSelectElement>("team-color")!;
    expect(select.tagName).toBe("SELECT");
    expect([...select.options].map(({ value, textContent }) => [value, textContent])).toEqual([
      ["", "No color"], ["blue", "Blue"], ["teal", "Teal"], ["green", "Green"], ["cyan", "Cyan"], ["purple", "Purple"],
      ["pink", "Pink"], ["orange", "Orange"], ["coral", "Coral"], ["yellow", "Yellow"],
    ]);
  });

  it("creates a team with a color and a description", async () => {
    await type(find("team-name"), "Front desk");
    await type(find("team-color"), "coral");
    expect(swatchOf(find("team-color")?.closest("label") ?? null)?.style.background).toBe("var(--identity-coral)");
    await type(find("team-description"), "  Reception and bookings ");
    await type(find("team-members"), "omar@clinic.test, lina@clinic.test");
    await click(byText("Add access group"));

    expect(fixture.sent).toEqual([{ method: "POST", path: "/api/agent-platform/teams",
      body: { name: "Front desk", members: ["omar@clinic.test", "lina@clinic.test"], description: "Reception and bookings", color: "coral" } }]);
    expect(fixture.changed).toBe(1);
    expect(find<HTMLInputElement>("team-name")!.value).toBe("");
    expect(find<HTMLSelectElement>("team-color")!.value).toBe("");
  });

  it("edits a team: the form starts from its color and description, and No color clears it", async () => {
    await click(find("team-team_ph")?.querySelector("button"));
    expect(find<HTMLInputElement>("team-name")!.value).toBe("Pharmacy");
    expect(find<HTMLSelectElement>("team-color")!.value).toBe("teal");
    expect(find<HTMLInputElement>("team-description")!.value).toBe("Dispensing and stock");

    await type(find("team-color"), "");
    await click(byText("Save"));
    expect(fixture.sent).toEqual([{ method: "GET", path: groupManagersPath("team_ph") }, { method: "PUT", path: "/api/agent-platform/teams/team_ph",
      body: { name: "Pharmacy", members: ["dana@clinic.test"], description: "Dispensing and stock", color: null } }]);
  });

  it("shows the server's refusal when the name is taken", async () => {
    await type(find("team-name"), "pharmacy");
    await click(byText("Add access group"));
    expect(host.querySelector("[role='alert']")?.textContent).toBe("There is already a team called Pharmacy.");
    expect(fixture.changed).toBe(0);
    expect(find<HTMLInputElement>("team-name")!.value).toBe("pharmacy");
  });

  it("still archives a team", async () => {
    await click([...find("team-team_lab")!.querySelectorAll("button")].find((button) => button.textContent === "Archive"));
    expect(fixture.sent).toEqual([{ method: "DELETE", path: "/api/agent-platform/teams/team_lab" }]);
  });
});
