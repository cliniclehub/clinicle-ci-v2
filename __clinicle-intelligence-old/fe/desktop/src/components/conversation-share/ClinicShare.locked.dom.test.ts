// @vitest-environment happy-dom
// E3 (E-K4): a conversation that held a locked department's clinic data says so in the share dialog; the server still
// decides, and its 409 (data_share_department) is shown in its words.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { seedViewer } from "@/lib/viewer";

const fixture = vi.hoisted(() => ({ tasks: [] as unknown[] }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: { ...original.initialState, bots: [{ id: "scout", name: "Scout", threadId: "t1", tasks: fixture.tasks }] }, dispatch: vi.fn() }) };
});

const { ConversationShareDialogs } = await import("./ConversationShareDialogs");
const { closeConversationDialog, openConversationDialog } = await import("./conversation-share");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ada = { email: "ada@clinic.example", name: "Ada" }, bob = { email: "bob@clinic.example", name: "Bob" };
let host: HTMLDivElement;
let root: Root;
const settle = () => act(async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); });

beforeEach(() => {
  seedViewer({ kind: "session", id: "s1", label: "Ada", email: ada.email, scopes: ["client"], expiresAt: 9, privateConversations: true,
    person: { id: "u_ada", ...ada, role: "staff", heads: [], departments: ["Billing"] }, clinic: { shared: true, approvalDefault: "ask", approvalCeiling: "auto" } } as never);
  vi.stubGlobal("fetch", vi.fn(async (_input: string, init?: RequestInit) => (init?.method ?? "GET") === "GET"
    ? reply(200, { starter: ada, people: [], eligible: [bob], mine: true })
    : reply(409, { error: "x", code: "data_share_department", errorKey: "serverError.data.shareOutside", errorParams: { name: "Bob", department: "Billing", bot: "Scout" } })));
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

async function show() {
  await act(async () => root.render(createElement(ConversationShareDialogs)));
  await act(async () => openConversationDialog({ kind: "person", botId: "scout", threadId: "t1" }));
  await settle();
}

it("says which department's clinic data the conversation holds, and shows the server's 409 when it is shared outside", async () => {
  fixture.tasks = [{ threadId: "t1", title: "T", createdAt: 1, lockedData: [{ department: "Billing", botId: "scout" }, { department: "Billing", botId: "other" }] }];
  await show();
  const note = document.querySelector('[role="note"][data-conversation-share-locked]')!;
  expect(note.textContent).toBe("This conversation holds clinic data that stays in Billing. It can be shared only with people in Billing.");
  await act(async () => { [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find((button) => button.textContent === "Share with Bob")!.click(); });
  await settle();
  expect(document.querySelector('[role="alertdialog"] [role="alert"]')!.textContent).toBe("Bob isn't in Billing, and Scout's clinic data stays in that department, so this conversation can't be shared with them.");
});

it("shows no notice for a conversation that holds none", async () => {
  fixture.tasks = [{ threadId: "t1", title: "T", createdAt: 1 }];
  await show();
  expect(document.querySelector("[data-conversation-share-locked]")).toBeNull();
});
