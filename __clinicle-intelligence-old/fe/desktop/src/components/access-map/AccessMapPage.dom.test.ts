// @vitest-environment happy-dom
// The Access Map page in a real DOM with the server and the canvas stubbed: what it stages, previews and publishes.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  applyMapChanges, diffMapViews, type AccessMapBot, type AccessMapChange, type AccessMapView, type PersonRoster,
} from "../../../../../be/ai/shared/access-map";
import { setLocale } from "@/lib/i18n";
import { ApiError } from "@/state/api";
import type { AccessMapCanvasProps } from "./contract";

const fixture = vi.hoisted(() => ({
  admin: true as boolean | null,
  phone: false,
  canvas: null as AccessMapCanvasProps | null,
  dispatch: vi.fn(),
  load: vi.fn(),
  apply: vi.fn(),
  saveLayout: vi.fn(),
  preview: vi.fn(),
}));

vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.admin }));
vi.mock("@/lib/use-media-query", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/use-media-query")>(),
  useMediaQuery: (query: string) => query.includes("max-width") ? fixture.phone : false,
}));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  useStore: () => ({ state: { bots: [] }, dispatch: fixture.dispatch }),
}));
vi.mock("./api", async (importOriginal) => ({
  ...await importOriginal<typeof import("./api")>(),
  accessMapApi: { load: fixture.load, apply: fixture.apply, saveLayout: fixture.saveLayout, preview: fixture.preview },
}));
vi.mock("../clinic/clinic-api", async (importOriginal) => ({
  ...await importOriginal<typeof import("../clinic/clinic-api")>(),
  listPeople: vi.fn(async () => ({ people: [{ id: "u_dana", email: "dana@clinic.test" }], ownerId: null, you: null })),
}));
vi.mock("./AccessMapCanvas", async () => {
  const { createElement: element } = await import("react");
  return {
    AccessMapCanvas: (props: AccessMapCanvasProps) => {
      fixture.canvas = props;
      return element("div", { "data-canvas-stub": "" });
    },
  };
});

const { AccessMapPage } = await import("./AccessMapPage");

const bot = (id: string, name: string, extra: Partial<AccessMapBot> = {}): AccessMapBot => ({
  id, name, description: "", botType: "document", state: "active", version: 3, access: { everyone: false, teams: [], people: [] },
  knowledge: true, delegation: null, hasDraft: false, ...extra,
});

const BASE: AccessMapView = {
  revision: "r1",
  bots: [
    bot("dosage", "Dosage guide"),
    bot("triage", "Triage notes", { access: { everyone: false, teams: ["doctors"], people: [] } }),
    bot("clinical", "Clinical orchestrator", { botType: "orchestrator", access: { everyone: false, teams: ["doctors"], people: [] }, delegation: { scope: "accessible", agentIds: [] } }),
    bot("draft", "Draft bot", { botType: null, state: null, version: null, access: null }),
  ],
  teams: [
    { id: "doctors", name: "Doctors", members: ["sam@clinic.test"], description: "", color: "teal" },
    { id: "reception", name: "Reception", members: [], description: "", color: "orange" },
  ],
  people: [
    { email: "dana@clinic.test", name: "Dana Ali", role: "member" },
    { email: "sam@clinic.test", name: "Sam Lee", role: "member" },
  ],
  orchestratorOrder: ["clinical"],
  layout: {},
};

const ROSTER: PersonRoster = {
  person: { email: "dana@clinic.test", name: "Dana Ali" },
  groups: [{ id: "doctors", name: "Doctors" }],
  orchestrator: { botId: "clinical", name: "Clinical orchestrator" },
  outranked: [],
  bots: [{ botId: "dosage", name: "Dosage guide", description: "", documents: 12, warnings: [] }],
  unreachable: [{ botId: "triage", name: "Triage notes", description: "", documents: 0, warnings: ["knowledgeOff"] }],
};

let host: HTMLDivElement;
let root: Root;
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const mount = async () => { flushSync(() => root.render(createElement(AccessMapPage))); await settle(); };
const click = async (element: Element | null | undefined) => {
  expect(element, "element to click").toBeTruthy();
  flushSync(() => (element as HTMLElement).click());
  await settle();
};
const type = async (element: Element | null, value: string) => {
  const input = element as HTMLInputElement;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  flushSync(() => input.dispatchEvent(new Event("input", { bubbles: true })));
  await settle();
};
const stage = async (changes: AccessMapChange[]) => { flushSync(() => fixture.canvas!.onStage(changes)); await settle(); };
const pendingCount = () => host.querySelector("[data-pending-count]")?.textContent;
const button = (label: string, scope: ParentNode = document.body) =>
  [...scope.querySelectorAll<HTMLElement>("button")].find((element) => element.getAttribute("aria-label") === label || element.textContent?.trim() === label);
const menuItem = (label: string) =>
  [...document.body.querySelectorAll<HTMLElement>('[role^="menuitem"]')].find((element) => element.textContent?.includes(label));
const editedBot = (id: string) => fixture.canvas!.view.bots.find((entry) => entry.id === id)!;

beforeEach(() => {
  setLocale("en");
  Object.assign(fixture, { admin: true, phone: false, canvas: null });
  for (const mock of [fixture.dispatch, fixture.load, fixture.apply, fixture.saveLayout, fixture.preview]) mock.mockReset();
  fixture.load.mockResolvedValue(BASE);
  fixture.saveLayout.mockResolvedValue({});
  fixture.preview.mockResolvedValue(ROSTER);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
});

describe("the Access Map page", () => {
  it("shows a non-administrator nothing and asks the server nothing", async () => {
    fixture.admin = false;
    await mount();
    expect(host.querySelector('[data-access-map-page="denied"]')).not.toBeNull();
    expect(host.textContent).toBe("");
    expect(fixture.load).not.toHaveBeenCalled();
  });

  it("waits while it does not yet know whether the person is an administrator", async () => {
    fixture.admin = null;
    await mount();
    expect(host.textContent).toContain("Access map");
    expect(host.querySelector("[data-access-map-palette]")).toBeNull();
    expect(fixture.load).not.toHaveBeenCalled();
  });

  it("counts staged changes against the published map and undoes the last one", async () => {
    await mount();
    expect(fixture.canvas!.base).toEqual(BASE);
    expect(pendingCount()).toBe("No changes");
    await stage([{ kind: "grant", botId: "dosage", target: { kind: "team", id: "reception" } }]);
    await stage([{ kind: "addMember", teamId: "reception", email: "dana@clinic.test" }]);
    expect(pendingCount()).toBe("2 changes");
    expect(editedBot("dosage").access!.teams).toEqual(["reception"]);
    expect(fixture.canvas!.base).toEqual(BASE);

    await click(button("Undo the last change"));
    expect(pendingCount()).toBe("1 change");
    expect(fixture.canvas!.view.teams.find(({ id }) => id === "reception")!.members).toEqual([]);

    await stage([{ kind: "revoke", botId: "dosage", target: { kind: "team", id: "reception" } }]);
    expect(pendingCount()).toBe("No changes");
    expect(button("Undo the last change")!.hasAttribute("disabled")).toBe(false);
    expect(button("Review and publish")!.hasAttribute("disabled")).toBe(true);
  });

  it("assigns a bot to a group from its palette menu, without a drag", async () => {
    await mount();
    await click(button("Assign Dosage guide to…", host));
    await click(menuItem("Doctors"));
    expect(editedBot("dosage").access!.teams).toEqual(["doctors"]);
    expect(pendingCount()).toBe("1 change");

    await click(button("Assign Dosage guide to…", host));
    expect(menuItem("Doctors")!.getAttribute("aria-checked")).toBe("true");
    await click(menuItem("Doctors"));
    expect(pendingCount()).toBe("No changes");
  });

  it("dims a bot with no published configuration and sends the person to the Bot Builder", async () => {
    await mount();
    const card = host.querySelector('[data-palette-bot="draft"]')!;
    expect(card.getAttribute("draggable")).toBe("false");
    expect(card.textContent).toContain("Publish in the Bot Builder first.");
    expect(button("Assign Draft bot to…", host)).toBeUndefined();
    await click(button("Open the Bot Builder", card));
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "botBuilder" });
  });

  it("stages a new group with a temporary id, a colour and a description", async () => {
    await mount();
    await click(host.querySelector('[role="tab"][data-tab="groups"]'));
    await click(button("New access group", host));
    const form = host.querySelector("[data-new-group]")!;
    const [name, description] = [...form.querySelectorAll("input")];
    await type(name!, "Pharmacy");
    await type(description!, "Dispensing staff");
    await click(form.querySelector('[role="radio"][aria-label="Purple"]'));
    await click(button("Create access group", form));

    const created = fixture.canvas!.view.teams.find(({ name: teamName }) => teamName === "Pharmacy")!;
    expect(created.id).toMatch(/^new:[0-9a-f-]{36}$/);
    expect(created).toMatchObject({ color: "purple", description: "Dispensing staff", members: [] });
    expect(pendingCount()).toBe("1 change");
    expect(fixture.canvas!.selection).toEqual({ kind: "team", teamId: created.id });
    expect(host.querySelector('[data-inspector="team"]')).not.toBeNull();
  });

  it("publishes exactly the difference between the published and the edited map, in plain words first", async () => {
    const staged: AccessMapChange[] = [
      { kind: "grant", botId: "dosage", target: { kind: "team", id: "doctors" } },
      { kind: "addMember", teamId: "doctors", email: "dana@clinic.test" },
      { kind: "revoke", botId: "triage", target: { kind: "team", id: "doctors" } },
      { kind: "grant", botId: "dosage", target: { kind: "person", email: "sam@clinic.test" } },
    ];
    const expected = diffMapViews(BASE, applyMapChanges(BASE, staged));
    const after: AccessMapView = { ...applyMapChanges(BASE, staged), revision: "r2" };
    fixture.apply.mockResolvedValue({ view: after, published: [{ botId: "dosage", version: 4 }, { botId: "triage", version: 4 }], createdTeams: {} });
    await mount();
    for (const change of staged) await stage([change]);
    await click(host.querySelector("[data-review]"));

    const dialog = document.body.querySelector("[data-review-dialog]")!;
    expect(dialog.querySelector('[data-review-group="team:doctors"]')!.getAttribute("aria-label")).toBe("Doctors: + Dana Ali, + Dosage guide, − Triage notes");
    expect(dialog.querySelector('[data-review-group="person:sam@clinic.test"]')!.getAttribute("aria-label")).toBe("Sam Lee: + Dosage guide");
    expect(dialog.querySelector("[data-review-warnings]")!.textContent).toContain("Nobody can reach Triage notes.");

    await click(dialog.querySelector("[data-publish]"));
    expect(fixture.apply).toHaveBeenCalledWith({ revision: "r1", changes: expected });
    expect(document.body.querySelector("[data-review-dialog]")).toBeNull();
    expect(document.body.querySelector("[data-notice-toast]")!.textContent).toBe("Published 4 changes.");
    expect(pendingCount()).toBe("No changes");
    expect(fixture.canvas!.base.revision).toBe("r2");
  });

  it("reloads after a 409, lays the staged changes over the newer map and says so", async () => {
    const newer: AccessMapView = { ...BASE, revision: "r9", teams: BASE.teams.map((team) => team.id === "reception" ? { ...team, members: ["sam@clinic.test"] } : team) };
    fixture.apply.mockRejectedValueOnce(new ApiError("The map changed", 409, { error: "stale", view: newer }));
    fixture.apply.mockResolvedValueOnce({ view: { ...newer, revision: "r10" }, published: [], createdTeams: {} });
    const staged: AccessMapChange[] = [{ kind: "addMember", teamId: "reception", email: "dana@clinic.test" }];
    await mount();
    await stage(staged);
    await click(host.querySelector("[data-review]"));
    await click(document.body.querySelector("[data-publish]"));

    expect(document.body.querySelector("[data-review-rebased]")!.textContent).toContain("Someone else changed the map");
    expect(fixture.canvas!.base.revision).toBe("r9");
    expect(fixture.canvas!.view.teams.find(({ id }) => id === "reception")!.members).toEqual(["sam@clinic.test", "dana@clinic.test"]);

    await click(document.body.querySelector("[data-publish]"));
    expect(fixture.apply).toHaveBeenLastCalledWith({ revision: "r9", changes: diffMapViews(newer, applyMapChanges(newer, staged)) });
    expect(pendingCount()).toBe("No changes");
  });

  it("asks for the map again when a 409 does not carry it", async () => {
    const newer: AccessMapView = { ...BASE, revision: "r3" };
    fixture.apply.mockRejectedValueOnce(new ApiError("The map changed", 409, { error: "stale" }));
    await mount();
    fixture.load.mockResolvedValueOnce(newer);
    await stage([{ kind: "grant", botId: "dosage", target: { kind: "everyone" } }]);
    await click(host.querySelector("[data-review]"));
    await click(document.body.querySelector("[data-publish]"));
    expect(fixture.load).toHaveBeenCalledTimes(2);
    expect(fixture.canvas!.base.revision).toBe("r3");
    expect(document.body.querySelector("[data-review-rebased]")).not.toBeNull();
    expect(pendingCount()).toBe("1 change");
  });

  it("previews one person with the changes not yet published", async () => {
    await mount();
    await stage([{ kind: "addMember", teamId: "doctors", email: "dana@clinic.test" }]);
    await click(host.querySelector("[data-view-as-trigger]")!.closest("button"));
    await click(menuItem("Dana Ali"));

    expect(fixture.preview).toHaveBeenLastCalledWith({ person: "dana@clinic.test", changes: [{ kind: "addMember", teamId: "doctors", email: "dana@clinic.test" }] });
    expect(fixture.canvas!.viewAs).toEqual(ROSTER);
    const panel = host.querySelector("[data-view-as]")!;
    expect(panel.textContent).toContain("Clinical orchestrator");
    expect(panel.querySelector('[data-roster-bot="dosage"]')!.textContent).toContain("12 documents");
    expect(panel.querySelector('[data-roster-bot="triage"]')!.textContent).toContain("Knowledge Base search is off");
    expect(panel.textContent).toContain("Includes the changes you have not published.");

    await stage([{ kind: "grant", botId: "dosage", target: { kind: "team", id: "doctors" } }]);
    expect(fixture.preview).toHaveBeenLastCalledWith({ person: "dana@clinic.test", changes: diffMapViews(BASE, fixture.canvas!.view) });

    await click(button("Stop viewing as", panel));
    expect(host.querySelector("[data-view-as]")).toBeNull();
    expect(fixture.canvas!.viewAs).toBeNull();
  });

  it("links the person being viewed to their Permissions page, for a viewer who may see permissions (spec §C-3.1)", async () => {
    const { seedViewer } = await import("@/lib/viewer");
    const { getOpenPerson } = await import("../access/access-nav");
    await mount();
    await click(host.querySelector("[data-view-as-trigger]")!.closest("button"));
    await click(menuItem("Dana Ali"));
    expect(button("Permissions", host.querySelector("[data-view-as]")!), "not a clinic account").toBeUndefined();
    seedViewer({ kind: "session", id: "s", label: "", scopes: ["admin", "client"], expiresAt: 0,
      person: { id: "u_ada", email: "ada@clinic.test", name: "Ada", role: "admin", heads: [], departments: [] }, clinic: { shared: true, approvalDefault: "ask", approvalCeiling: "auto", ownerSet: true } } as never);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await click(button("Permissions", host.querySelector("[data-view-as]")!));
    expect(getOpenPerson()).toBe("u_dana");
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "people" });
    seedViewer({ kind: "loopback" });
  });

  it("saves the whole layout once the dragging stops, keeping unpublished groups local", async () => {
    vi.useFakeTimers();
    try {
      fixture.load.mockResolvedValue({ ...BASE, layout: { everyone: { x: 0, y: 0 } } });
      flushSync(() => root.render(createElement(AccessMapPage)));
      await vi.runAllTimersAsync();
      flushSync(() => fixture.canvas!.onLayout({ "team:doctors": { x: 10, y: 20 } }));
      flushSync(() => fixture.canvas!.onLayout({ "team:doctors": { x: 40, y: 20 }, "team:new:abc": { x: 1, y: 1 } }));
      expect(fixture.saveLayout).not.toHaveBeenCalled();
      await vi.runAllTimersAsync();
      expect(fixture.saveLayout).toHaveBeenCalledTimes(1);
      expect(fixture.saveLayout).toHaveBeenCalledWith({ nodes: { everyone: { x: 0, y: 0 }, "team:doctors": { x: 40, y: 20 } } });
      expect(fixture.canvas!.view.layout["team:new:abc"]).toEqual({ x: 1, y: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("edits a group from the inspector", async () => {
    await mount();
    flushSync(() => fixture.canvas!.onSelect({ kind: "team", teamId: "doctors" }));
    await settle();
    const inspector = host.querySelector('[data-inspector="team"]')!;
    const name = inspector.querySelector<HTMLInputElement>('input[aria-label="Name"]')!;
    await type(name, "Physicians");
    flushSync(() => name.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
    await settle();
    await click(button("Remove Sam Lee", inspector));
    expect(fixture.canvas!.view.teams.find(({ id }) => id === "doctors")).toMatchObject({ name: "Physicians", members: [] });

    await click(button("Archive access group", host.querySelector('[data-inspector="team"]')!));
    expect(fixture.canvas!.view.teams.some(({ id }) => id === "doctors")).toBe(false);
    expect(fixture.canvas!.selection).toBeNull();
  });

  it("gives the canvas the full width until something is chosen, and closes the details by their button or Escape", async () => {
    await mount();
    const side = () => host.querySelector("[data-access-map-side]");
    expect(side()).toBeNull();
    expect(host.textContent).toContain("choose anything to see who has what");

    flushSync(() => fixture.canvas!.onSelect({ kind: "bot", botId: "dosage" }));
    await settle();
    expect(side()!.querySelector('[data-inspector="bot"]')).not.toBeNull();
    await click(button("Close details", side()!));
    expect(side()).toBeNull();

    flushSync(() => fixture.canvas!.onSelect({ kind: "team", teamId: "doctors" }));
    await settle();
    flushSync(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await settle();
    expect(side()).toBeNull();
    expect(fixture.canvas!.selection).toBeNull();
  });

  it("drops the details when what they showed is undone", async () => {
    await mount();
    await click(host.querySelector('[role="tab"][data-tab="groups"]'));
    await click(button("New access group", host));
    await type(host.querySelector("[data-new-group] input"), "Pharmacy");
    await click(button("Create access group", host.querySelector("[data-new-group]")!));
    expect(host.querySelector('[data-access-map-side] [data-inspector="team"]')).not.toBeNull();
    await click(button("Undo the last change"));
    expect(host.querySelector("[data-access-map-side]")).toBeNull();
    expect(fixture.canvas!.selection).toBeNull();
  });

  it("fits a bot's ID, type and state on two lines", async () => {
    await mount();
    const card = host.querySelector('[data-palette-bot="dosage"]')!;
    const meta = card.querySelector("[data-bot-meta]")!;
    expect(meta.textContent).toContain("dosage");
    expect(meta.textContent).toContain("Document assistant");
    expect(card.textContent).toContain("v3");
    expect(card.querySelector(".sr-only")!.textContent).toBe("Published v3");
    expect(button("Copy the ID dosage", card)).toBeDefined();
  });

  it("shows a person's email under their name only when it says something the name does not", async () => {
    const nameless = { email: "rana@clinic.test", name: "rana@clinic.test", role: "member" as const };
    fixture.load.mockResolvedValue({ ...BASE, people: [...BASE.people, nameless, { email: "omar@clinic.test", name: "", role: "member" as const }] });
    await mount();
    await click(host.querySelector('[role="tab"][data-tab="people"]'));
    const count = (text: string, scope: Element) => scope.textContent!.split(text).length - 1;
    expect(count("rana@clinic.test", host.querySelector('[data-palette-person="rana@clinic.test"]')!)).toBe(1);
    expect(count("omar@clinic.test", host.querySelector('[data-palette-person="omar@clinic.test"]')!)).toBe(1);
    expect(count("dana@clinic.test", host.querySelector('[data-palette-person="dana@clinic.test"]')!)).toBe(1);
    expect(host.querySelector('[data-palette-person="dana@clinic.test"]')!.textContent).toContain("Dana Ali");

    flushSync(() => fixture.canvas!.onSelect({ kind: "person", email: "rana@clinic.test" }));
    await settle();
    const inspector = host.querySelector('[data-inspector="person"]')!;
    expect(inspector.querySelector("h2")!.textContent).toBe("rana@clinic.test");
    expect([...inspector.querySelectorAll("dt")].map((term) => term.textContent)).toEqual(["Role"]);
  });

  it("names a member once in the phone lists when they have no display name", async () => {
    fixture.phone = true;
    fixture.load.mockResolvedValue({
      ...BASE,
      people: [...BASE.people, { email: "rana@clinic.test", name: "rana@clinic.test", role: "member" as const }],
      teams: BASE.teams.map((team) => team.id === "reception" ? { ...team, members: ["rana@clinic.test"] } : team),
    });
    await mount();
    const reception = host.querySelector('[data-list-section="team:reception"]')!;
    expect(reception.textContent!.split("rana@clinic.test").length - 1).toBe(1);
    const doctors = host.querySelector('[data-list-section="team:doctors"]')!;
    expect(doctors.textContent).toContain("Sam Lee");
    expect(doctors.textContent).toContain("sam@clinic.test");
  });

  it("becomes lists with the same menus at phone width", async () => {
    fixture.phone = true;
    await mount();
    expect(host.querySelector("[data-canvas-stub]")).toBeNull();
    expect(host.querySelector("[data-access-map-palette]")).toBeNull();
    const list = host.querySelector("[data-access-map-list]")!;
    expect([...list.querySelectorAll("[data-list-section]")].map((section) => section.getAttribute("data-list-section")))
      .toEqual(["everyone", "team:doctors", "team:reception", "unplaced"]);

    await click(button("Assign Dosage guide to…", list));
    await click(menuItem("Reception"));
    expect(pendingCount()).toBe("1 change");
    expect(list.querySelector('[data-list-section="team:reception"]')!.textContent).toContain("Dosage guide");
    expect(list.querySelector('[data-list-section="team:reception"] li.border-dashed')!.textContent).toContain("Dosage guide");
    expect(list.querySelector('[data-list-section="team:doctors"] li.border-dashed')).toBeNull();

    await click(list.querySelector('[data-list-section="team:doctors"] header button'));
    expect(document.body.querySelector('[data-access-map-sheet] [data-inspector="team"]')).not.toBeNull();
  });
});
