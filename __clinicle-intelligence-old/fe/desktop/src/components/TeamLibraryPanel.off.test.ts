// @vitest-environment happy-dom
import { createElement, createRef } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const server = vi.hoisted(() => ({ catalog: (async () => ({})) as () => Promise<object> }));
vi.mock("./lazy-screens", () => ({ NewBotDialog: () => null }));
vi.mock("@/state/store", () => ({
  api: async (path: string) => path === "/api/team-library/catalog" ? server.catalog() : { organization: null, packages: [] },
  useStore: () => ({ dispatch: vi.fn(), state: { config: null, bots: [], sections: [] } }),
}));

const { TeamLibraryPanel } = await import("./TeamLibraryPanel");

const entry = { slug: "engineering", name: "Release Crew", summary: "Plan and ship software.", category: "Engineering",
  manifest: "teams/engineering/team.mausteam.json", readme: "teams/engineering/README.md", members: 1, skills: [], requires: { apps: [] } };
const repositoryUrl = "https://example.com/teams";

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { flushSync(() => root.unmount()); host.remove(); });

const shown = () => document.body.textContent ?? "";
const render = (catalog: () => Promise<object>) => {
  server.catalog = catalog;
  flushSync(() => root.render(createElement(TeamLibraryPanel, { onClose: vi.fn(), onImported: vi.fn(), returnFocusRef: createRef<HTMLButtonElement>() })));
};
async function open(catalog: object) {
  render(async () => catalog);
  await vi.waitFor(() => expect(shown()).not.toContain("Loading templates"));
  return shown;
}
function search(words: string) {
  const input = document.querySelector<HTMLInputElement>('input[aria-label="Search templates"]')!;
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  flushSync(() => { set.call(input, words); input.dispatchEvent(new Event("input", { bubbles: true })); });
}
const press = (name: string) => flushSync(() => [...document.querySelectorAll("button")].find((button) => button.textContent === name)!.click());
const cards = () => document.querySelectorAll("[data-ready-bot]").length;

describe("Templates and the community library", () => {
  it("shows the community teams and the way to their repository when the server lists them", async () => {
    const text = await open({ repositoryUrl, teams: [entry] });
    await vi.waitFor(() => expect(text()).toContain("Release Crew"));
    expect(text()).toContain("Community templates");
    expect(text()).toContain("Community repo");
  });

  it("shows only the ready-made bots when the library is off: no community section, repository button or empty notice", async () => {
    const text = await open({ repositoryUrl, teams: [], off: true });
    await vi.waitFor(() => expect(text()).not.toContain("Community templates"));
    expect(text()).not.toContain("Community repo");
    expect(document.querySelector("[data-ready-bot]")).not.toBeNull();
    expect(text()).not.toContain("No templates found");
  });

  it("still says nothing matched when a search finds no ready-made bot", async () => {
    const text = await open({ repositoryUrl, teams: [], off: true });
    await vi.waitFor(() => expect(text()).not.toContain("Community templates"));
    search("no bot is called this");
    await vi.waitFor(() => expect(text()).toContain("No templates found"));
  });

  it("when off, a search that matches a ready-made bot shows it with no empty notice", async () => {
    const text = await open({ repositoryUrl, teams: [], off: true });
    await vi.waitFor(() => expect(text()).not.toContain("Community templates"));
    search("plant");
    await vi.waitFor(() => expect(cards()).toBe(1));
    expect(text()).not.toContain("No templates found");
  });

  it("when off, a category with no match keeps the categories and says nothing matched", async () => {
    const text = await open({ repositoryUrl, teams: [], off: true });
    await vi.waitFor(() => expect(text()).not.toContain("Community templates"));
    press("Design");
    search("plant");
    await vi.waitFor(() => expect(cards()).toBe(0));
    expect(text()).toContain("No templates found");
    press("All");
    expect(cards()).toBe(1);
    expect(text()).not.toContain("No templates found");
  });

  it("offers no way to the repository before the server has said the library is on", async () => {
    render(() => new Promise(() => {}));
    expect(shown()).toContain("Loading templates");
    expect(shown()).not.toContain("Community repo");
    flushSync(() => root.unmount());
    root = createRoot(host);
    render(async () => { throw new Error("The server can't be reached"); });
    await vi.waitFor(() => expect(shown()).toContain("The server can't be reached"));
    expect(shown()).not.toContain("Community repo");
  });
});
