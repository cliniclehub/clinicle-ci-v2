// @vitest-environment happy-dom
// D6 (K24): sharing a conversation on a clinic server. The dialog reads GET …/people, the starter adds or removes one
// colleague at a time (PUT the current list plus or minus that address), a reader only sees who has it, the server's
// refusals are shown in its words, and a reader's fork says it is theirs. Never "Share with the team".
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { seedViewer } from "@/lib/viewer";

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  const state = { ...original.initialState, bots: [{ id: "scout", name: "Scout", threadId: "t1", tasks: [] }] };
  return { ...original, useStore: () => ({ state, dispatch: vi.fn() }) };
});

const { ConversationShareDialogs } = await import("./ConversationShareDialogs");
const { ForkYours } = await import("./ForkYours");
const { closeConversationDialog, openConversationDialog, readsSharedWith, shareChoices, sharePlace } = await import("./conversation-share");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ada = { email: "ada@clinic.example", name: "Ada" }, bob = { email: "bob@clinic.example", name: "Bob" }, cy = { email: "cy@clinic.example", name: "Cy" };
const session = { kind: "session" as const, id: "s1", label: "Ada", email: ada.email, scopes: ["client"], expiresAt: 9, privateConversations: true as const,
  person: { id: "u_ada", ...ada, role: "staff" as const, heads: [], departments: [] }, clinic: { shared: true, approvalDefault: "ask" as const, approvalCeiling: "auto" as const } };

let sent: Array<{ method: string; path: string; body: unknown }> = [];
let answer: (method: string, body: unknown) => Response;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  sent = [];
  seedViewer(session);
  answer = (method) => (method === "GET" ? reply(200, { starter: ada, people: [], eligible: [bob, cy], mine: true }) : reply(200, { people: [], shared: true }));
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ method, path: new URL(input, "http://x").pathname, body });
    return answer(method, body);
  }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => closeConversationDialog());
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const settle = () => act(async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); });
const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find((each) => each.textContent === label)!;
async function show() {
  await act(async () => root.render(createElement(ConversationShareDialogs)));
  await act(async () => openConversationDialog({ kind: "person", botId: "scout", threadId: "t9" }));
  await settle();
}

describe("what a clinic conversation offers", () => {
  it("shares a private one, or one the person shared, with a person; never the team; nothing for one shared with them", () => {
    const bot = {};
    expect(shareChoices(bot, { private: true }, "clinic")).toEqual({ team: false, person: true });
    expect(shareChoices(bot, { shared: true, sharedWith: { name: "Bob", byYou: true } }, "clinic")).toEqual({ team: false, person: true });
    expect(shareChoices(bot, { shared: true, sharedWith: { name: "Bob" } }, "clinic"), "shared with you, not the starter").toEqual({ team: false, person: false });
    expect(shareChoices(bot, { private: true, sharedChat: true }, "clinic"), "the bot's shared chat").toEqual({ team: false, person: false });
    expect(shareChoices({ defaultBot: { person: "ada@clinic.example" } }, { private: true }, "clinic"), "their own MausBot").toEqual({ team: false, person: false });
    expect(shareChoices(bot, { private: true }, "team"), "a team keeps today's result").toEqual({ team: true, person: true });
    expect(shareChoices(bot, { private: true }, true)).toEqual({ team: true, person: true });
    expect(shareChoices(bot, { private: true }, null)).toEqual({ team: false, person: false });
  });

  it("names the place from the viewer: a clinic account on a shared server shares in the clinic", () => {
    expect(sharePlace(null, { kind: "person", person: session.person, clinic: session.clinic })).toBe("clinic");
    expect(sharePlace("Acme", { kind: "unknown" })).toBe("team");
    expect(sharePlace(null, { kind: "local" })).toBeNull();
    expect(readsSharedWith({ shared: true, sharedWith: { name: "Bob" } }, "clinic")).toBe(true);
    expect(readsSharedWith({ shared: true, sharedWith: { name: "Bob", byYou: true } }, "clinic")).toBe(false);
  });
});

describe("the clinic share dialog", () => {
  it("lists the colleagues the server offers, PUTs the current list plus the one chosen, and never offers the team", async () => {
    answer = (method) => (method === "GET" ? reply(200, { starter: ada, people: [bob], eligible: [bob, cy], mine: true }) : reply(200, { people: [bob, cy], shared: true }));
    await show();
    expect(sent).toEqual([{ method: "GET", path: "/api/bots/scout/tasks/t9/people", body: undefined }]);
    expect(dialog()?.textContent).toContain("Already shared with Bob.");
    expect(dialog()?.textContent).not.toContain("Share with the team");
    const select = dialog()!.querySelector("select")!;
    expect([...select.options].map((option) => option.textContent), "Bob already has it").toEqual(["Cy"]);
    expect(button("Cancel"), "a share is waiting to be confirmed, so the other button cancels it").toBeTruthy();
    await act(async () => button("Share with Cy").click());
    await settle();
    expect(sent.at(-1)).toEqual({ method: "PUT", path: "/api/bots/scout/tasks/t9/people", body: { people: ["bob@clinic.example", "cy@clinic.example"] } });
    expect(dialog()).toBeNull();
  });

  it("removes one colleague by sending the list without them, and stays open", async () => {
    let list = [bob, cy];
    answer = (method, body) => {
      if (method === "PUT") { list = list.filter((person) => (body as { people: string[] }).people.includes(person.email)); return reply(200, { people: list, shared: true }); }
      return reply(200, { starter: ada, people: list, eligible: [bob, cy], mine: true });
    };
    await show();
    expect(dialog()?.textContent).toContain("Already shared with Bob and Cy.");
    await act(async () => dialog()!.querySelector<HTMLButtonElement>('[data-remove-reader="bob@clinic.example"]')!.click());
    await settle();
    expect(sent.find((each) => each.method === "PUT")).toEqual({ method: "PUT", path: "/api/bots/scout/tasks/t9/people", body: { people: ["cy@clinic.example"] } });
    expect(dialog()?.textContent).toContain("Already shared with Cy.");
    expect(dialog()).not.toBeNull();
  });

  it("leaves out a reader the server no longer resolves: no chip, no name, never an empty address in a PUT", async () => {
    const gone = { email: "", name: "" };
    answer = (method) => (method === "GET" ? reply(200, { starter: ada, people: [bob, gone], eligible: [bob, cy], mine: true }) : reply(200, { people: [bob, cy], shared: true }));
    await show();
    expect(dialog()?.textContent).toContain("Already shared with Bob.");
    expect([...dialog()!.querySelectorAll<HTMLElement>("[data-remove-reader]")].map((chip) => chip.dataset.removeReader)).toEqual(["bob@clinic.example"]);
    await act(async () => button("Share with Cy").click());
    await settle();
    expect(sent.at(-1)).toEqual({ method: "PUT", path: "/api/bots/scout/tasks/t9/people", body: { people: ["bob@clinic.example", "cy@clinic.example"] } });
  });

  it("names no unresolved reader to someone it was shared with", async () => {
    answer = () => reply(200, { starter: bob, people: [{ email: "", name: "" }], eligible: [], mine: false });
    await show();
    expect(dialog()?.textContent).toContain("Shared by Bob.");
    expect(dialog()?.textContent).not.toContain("Already shared with");
  });

  it("says so when no colleague can chat with the bot", async () => {
    answer = () => reply(200, { starter: ada, people: [], eligible: [], mine: true });
    await show();
    expect(dialog()?.textContent).toContain("No colleague can chat with Scout yet.");
    expect(button("Share with…").disabled).toBe(true);
  });

  it("shows the server's refusal in its words when someone has no account here", async () => {
    answer = (method) => (method === "GET" ? reply(200, { starter: ada, people: [], eligible: [bob], mine: true })
      : reply(409, { error: "x@y.test doesn't have an account here.", errorKey: "serverError.share.notClinicPerson", errorParams: { name: "x@y.test" } }));
    await show();
    await act(async () => button("Share with Bob").click());
    await settle();
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe("x@y.test doesn't have an account here.");
  });

  it("shows the refusal for a conversation that used restricted data", async () => {
    const words = "Bob isn't in Finance, and Scout's clinic data stays in that department, so this conversation can't be shared with them.";
    answer = (method) => (method === "GET" ? reply(200, { starter: ada, people: [], eligible: [bob], mine: true })
      : reply(409, { error: words, errorKey: "serverError.data.shareOutside", errorParams: { name: "Bob", department: "Finance", bot: "Scout" } }));
    await show();
    await act(async () => button("Share with Bob").click());
    await settle();
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe(words);
    expect(dialog(), "stays open").not.toBeNull();
  });

  it("shows a reader who started it and who has it, with nothing to change", async () => {
    answer = () => reply(200, { starter: bob, people: [ada, cy], eligible: [], mine: false });
    await show();
    expect(dialog()?.textContent).toContain("Shared by Bob.");
    expect(dialog()?.textContent).toContain("Already shared with Ada and Cy.");
    expect(dialog()!.querySelector("select")).toBeNull();
    expect(dialog()!.querySelector("[data-remove-reader]")).toBeNull();
    await act(async () => button("Close").click());
    expect(sent.filter((each) => each.method === "PUT")).toEqual([]);
    expect(dialog()).toBeNull();
  });
});

describe("a reader's fork", () => {
  it("says the fork is theirs on a clinic server, and says nothing anywhere else", async () => {
    await act(async () => root.render(createElement(ForkYours)));
    expect(host.querySelector("[data-fork-yours]")?.textContent).toBe("This fork is yours. Only you can see it, and the conversation it came from is unchanged.");
    await act(async () => { seedViewer({ kind: "loopback" }); });
    expect(host.querySelector("[data-fork-yours]")).toBeNull();
  });
});
