// B§3.15: on a shared clinic server every conversation is its starter's. Clicking a bot opens the person's own latest
// conversation with it, or makes one with `select: false` (the bot's selected conversation is the server's one choice for
// everyone, K44). It never lands on the bot's main chat (nobody's), on a conversation shared with the person, or on
// another person's.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const server = vi.hoisted(() => ({ calls: [] as Array<[string, RequestInit | undefined]>, answer: null as unknown }));
vi.mock("./api", () => ({
  api: vi.fn(async (path: string, init?: RequestInit) => {
    server.calls.push([path, init]);
    return server.answer;
  }),
}));

import { openBot } from "./thread-navigation";
import { ownChatOf, setTeamChats } from "./team-chats";

const CLINIC = { teamId: "clinic", member: false, clinic: true as const };
const scout = (tasks: Array<Record<string, unknown>>) => ({ id: "scout", threadId: "scout-main", mainThreadId: "scout-main", tasks: [{ threadId: "scout-main", createdAt: 1 }, ...tasks] as never });

beforeEach(() => { server.calls.length = 0; server.answer = null; });
afterEach(() => { setTeamChats(null); });

it("opens the person's own newest conversation, never the main chat, one shared with them or another person's", () => {
  const bot = scout([
    { threadId: "ada-old", createdAt: 2 }, { threadId: "ada-new", createdAt: 3, updatedAt: 9, shared: true, sharedWith: { name: "Bob", byYou: true } },
    { threadId: "from-bob", createdAt: 30, updatedAt: 99, shared: true, sharedWith: { name: "Bob" } },
    { threadId: "cy-chat", createdAt: 40, updatedAt: 100 },
  ]);
  expect(ownChatOf(bot, { ...CLINIC, opened: ["ada-old", "ada-new"] }), "their own, even one they shared").toBe("ada-new");
  expect(ownChatOf(bot, { ...CLINIC, opened: [] }), "none of theirs: one is made").toBeNull();
});

it("with none yet, the click makes one that is not selected for everyone, opens it, and a second click makes no second", async () => {
  setTeamChats({ ...CLINIC, opened: [] });
  const dispatch = vi.fn();
  const made = { id: "scout", threadId: "scout-main", mainThreadId: "scout-main", tasks: [{ threadId: "scout-main" }, { threadId: "ada-chat", createdAt: 5 }], messages: [] };
  server.answer = { bot: made, task: { threadId: "ada-chat" } };
  const bot = scout([{ threadId: "from-bob", createdAt: 30, shared: true, sharedWith: { name: "Bob" } }]);
  openBot(dispatch, bot, false);
  openBot(dispatch, bot, false);
  await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(2));
  expect(server.calls).toEqual([["/api/bots/scout/tasks", { method: "POST", body: JSON.stringify({ select: false }) }]]);
  const actions = dispatch.mock.calls.map(([action]) => action);
  expect(actions[0]).toMatchObject({ type: "taskSwitched", bot: { id: "scout", threadId: "ada-chat" } });
  expect(actions[1]).toEqual({ type: "select", id: "scout" });
  dispatch.mockClear();
  openBot(dispatch, { ...made } as never, false);
  expect(dispatch.mock.calls.map(([action]) => action), "now theirs: opened, nothing made").toEqual([{ type: "switchTask", botId: "scout", threadId: "ada-chat" }]);
  expect(server.calls.length).toBe(1);
});
