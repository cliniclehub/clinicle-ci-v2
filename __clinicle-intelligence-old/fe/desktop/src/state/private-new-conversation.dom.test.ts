// @vitest-environment happy-dom
// K44: on a shared clinic server a new conversation is its starter's alone, so it is made with `select: false` (the bot's
// selected conversation is the server's one choice for everyone) and this page opens it by itself, empty; a bot's
// browser view names the conversation shown. Anywhere else, creation is as before.
import { createElement, type Dispatch } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { browserScope } from "@/lib/team-browser";
import { conversationsPrivate, seedViewer } from "@/lib/viewer";
import { initialState, openedNewConversation, StoreProvider, useStore, type Action, type AppState, type Bot } from "./store";

const old = { id: "m1", at: 1, role: "user" as const, kind: "text" as const, text: "someone else's selected conversation", parentId: null };
const profile = (): Bot => ({
  id: "B", name: "B", threadId: "B-old", title: "", description: "", color: "green", unread: false, notifications: true,
  messages: [old], activeLeafId: "m1", modelSelection: { instanceId: "fake", model: "test" },
  tasks: [{ threadId: "B-old", title: "Existing", createdAt: 1 }],
});
const created = () => ({ ...profile(), tasks: [...profile().tasks!, { threadId: "B-new", title: "New thread", createdAt: 2, approvalMode: "ask" as const }] });
class OfflineEvents { onopen = null; onerror = null; onmessage = null; close() {} }

const clinic = { shared: true, approvalDefault: "ask" as const, approvalCeiling: "auto" as const };
const person = { id: "u_ada", email: "ada@clinic.example", name: "Ada", role: "staff" as const, heads: [], departments: [] };
const original = { bots: initialState.bots, selectedId: initialState.selectedId, activeView: initialState.activeView };
let host: HTMLDivElement;
let root: Root;
let seen: AppState;
let dispatch: Dispatch<Action>;
let requests: ReturnType<typeof vi.fn<typeof fetch>>;
function Probe() {
  ({ state: seen, dispatch } = useStore());
  return null;
}

beforeEach(() => {
  Object.assign(initialState, { bots: [profile()], selectedId: "B", activeView: "chat" });
  requests = vi.fn<typeof fetch>(async (path) => path === "/api/bots/B/tasks"
    ? new Response(JSON.stringify({ bot: created(), task: { threadId: "B-new", title: "New thread", createdAt: 2 } }), { status: 201 })
    : new Promise<Response>(() => {}));
  vi.stubGlobal("fetch", requests);
  vi.stubGlobal("EventSource", OfflineEvents);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  Object.assign(initialState, original);
  vi.unstubAllGlobals();
});

const createBody = () => JSON.parse(String(requests.mock.calls.find(([path]) => path === "/api/bots/B/tasks")![1]!.body));

it("makes a clinic person's new conversation unselected and opens it here, empty, with its own settings", async () => {
  seedViewer({ kind: "session", id: "s", label: "", scopes: ["client"], expiresAt: 1, person, clinic, privateConversations: true });
  flushSync(() => root.render(createElement(StoreProvider, null, createElement(Probe))));
  flushSync(() => dispatch({ type: "newTask", botId: "B" }));
  await vi.waitFor(() => expect(seen.bots[0]!.threadId).toBe("B-new"));
  expect(createBody()).toEqual({ select: false });
  expect(seen.bots[0]).toMatchObject({ threadId: "B-new", messages: [], hasMore: false, activeLeafId: null, approvalMode: "ask" });
  expect(seen.selectedId).toBe("B");
});

it("asks nothing new anywhere else", async () => {
  seedViewer({ kind: "loopback" });
  flushSync(() => root.render(createElement(StoreProvider, null, createElement(Probe))));
  flushSync(() => dispatch({ type: "newTask", botId: "B" }));
  await vi.waitFor(() => expect(requests.mock.calls.some(([path]) => path === "/api/bots/B/tasks")).toBe(true));
  expect(createBody()).toEqual({});
});

it("opens a made conversation on its own id even when the server's answer names another selected one", () => {
  const bot = openedNewConversation({ ...created(), tasks: created().tasks!.map((task) => ({ ...task, pinnedMessageId: task.threadId === "B-old" ? "m1" : undefined })) }, "B-new");
  expect(bot).toMatchObject({ threadId: "B-new", messages: [], hasMore: false, activeLeafId: null, approvalMode: "ask", pinnedMessageId: undefined });
});

it("names the conversation shown on a bot's browser view on a shared clinic server, as on a Team Cloud", () => {
  const viewer = { kind: "person" as const, person, clinic };
  expect(browserScope(conversationsPrivate(viewer), "B-new")).toEqual({ threadId: "B-new" });
  expect(browserScope(conversationsPrivate({ ...viewer, clinic: { ...clinic, shared: false } }), "B-new")).toEqual({});
  expect(browserScope(conversationsPrivate({ kind: "local" }), "B-new")).toEqual({});
});
