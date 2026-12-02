import { describe, expect, it } from "vitest";

import { createAutomationDestinations, type AutomationDestinationDeps } from "./automation-destinations.ts";
import { CLOUD_OUTSIDE_KEY } from "./cloud-sharing.ts";
import type { Routine } from "./routines.ts";

function world(writer: string, cloud = true, earlier: Array<{ webhookId: string; botId: string; resultsThreadId: string }> = []) {
  const tasks = new Map([["person-chat", { threadId: "person-chat", title: "Person" }], ["hook-chat", { threadId: "hook-chat", title: "Hook · Results" }]]);
  const opened: Array<[string, string]> = [];
  const outside: string[] = [];
  let made = 0;
  const store = {
    bot: () => ({ id: "bot" }),
    createTask: (_botId: string, title: string, ...rest: unknown[]) => { const task = { threadId: `made-${++made}`, title }; tasks.set(task.threadId, task); (rest[6] as ((made: { threadId: string }) => void) | undefined)?.(task); return task; },
    messagesFor: () => [],
    taskByThread: (_botId: string, threadId: string) => tasks.get(threadId),
  } as unknown as AutomationDestinationDeps["store"];
  const destinations = createAutomationDestinations({ store, mainThread: () => "main", runs: () => earlier,
    cloud: cloud ? { owner: "owner", opener: () => writer, reportFromOthers: () => false, opened: (threadId, person) => { opened.push([threadId, person]); }, outside: (threadId) => { outside.push(threadId); } } : null });
  return { destinations, opened, outside, tasks };
}
const routine = { id: "r", name: "Daily", botId: "bot", resultsThreadId: "person-chat" } as Routine;

describe("where an automation reports on a Cloud", () => {
  it("keeps the chat a person's routine chose", () => {
    expect(world("p_someone").destinations.routine(routine, false)).toEqual({ threadId: "person-chat" });
  });

  it("gives a routine outside work wrote a chat of its own, whatever chat it names", () => {
    const w = world(CLOUD_OUTSIDE_KEY);
    expect(w.destinations.routine(routine, false)).toEqual({ threadId: "made-1" });
    expect(w.opened).toEqual([["made-1", CLOUD_OUTSIDE_KEY]]);
  });

  it("names an event's own chat, never a person's or the chat a wait reports to", () => {
    const { destinations } = world("owner");
    expect(destinations.eventChat({ botId: "bot", routineName: "Hook", resultsThreadId: "hook-chat" })).toBe("hook-chat");
    expect(destinations.eventChat({ botId: "bot", routineName: "Hook", resultsThreadId: "person-chat" })).toBeUndefined();
    expect(destinations.eventChat({ botId: "bot", routineName: "Hook", resultsThreadId: "hook-chat", eventSource: "wait" })).toBeUndefined();
  });

  it("records an event's own chat as holding outside work", () => {
    const w = world("owner");
    expect(w.destinations.event({ webhookId: "w", webhookName: "Hook", botId: "bot" })).toBe("made-1");
    expect(w.outside).toEqual(["made-1"]);
  });
});

describe("where an outside event reports on a desktop or self-hosted home", () => {
  const event = { webhookId: "w", webhookName: "Hook", botId: "bot" };

  it("opens a chat of its own instead of piling into the main chat", () => {
    const w = world("owner", false);
    expect(w.destinations.event(event)).toBe("made-1");
    expect(w.tasks.get("made-1")).toMatchObject({ title: "Hook · Results" });
    expect(w.outside).toEqual([]);
  });

  it("keeps using that chat for the webhook's later runs", () => {
    const w = world("owner", false, [{ webhookId: "w", botId: "bot", resultsThreadId: "hook-chat" }]);
    expect(w.destinations.event(event)).toBe("hook-chat");
  });

  it("moves off a person's chat that an older run reported into", () => {
    const w = world("owner", false, [{ webhookId: "w", botId: "bot", resultsThreadId: "person-chat" }]);
    expect(w.destinations.event(event)).toBe("made-1");
  });
});

describe("where a routine reports on a clinic server (K6)", () => {
  function clinic(person: string | null) {
    const tasks = new Map([["ada-chat", { threadId: "ada-chat", title: "Ada" }]]);
    const opened: Array<[string, string]> = [];
    let made = 0;
    const store = {
      bot: () => ({ id: "bot" }),
      createTask: (_botId: string, title: string, ...rest: unknown[]) => { const task = { threadId: `made-${++made}`, title }; tasks.set(task.threadId, task); (rest[6] as ((made: { threadId: string }) => void) | undefined)?.(task); return task; },
      messagesFor: () => [],
      taskByThread: (_botId: string, threadId: string) => tasks.get(threadId),
    } as unknown as AutomationDestinationDeps["store"];
    const destinations = createAutomationDestinations({ store, mainThread: () => "main", runs: () => [], cloud: null,
      clinic: () => ({ opener: () => person, opened: (threadId, key) => { opened.push([threadId, key]); } }) });
    return { destinations, opened };
  }

  it("keeps the person's chosen chat", () => {
    expect(clinic("p_ada").destinations.routine({ ...routine, resultsThreadId: "ada-chat" } as Routine, false)).toEqual({ threadId: "ada-chat" });
  });

  it("opens the person a chat of their own instead of the main chat nobody can see", () => {
    for (const [chosen, forceNew] of [[null, false], ["ada-chat", true]] as const) {
      const w = clinic("p_ada");
      expect(w.destinations.routine({ ...routine, resultsThreadId: chosen } as unknown as Routine, forceNew)).toEqual({ threadId: "made-1" });
      expect(w.opened).toEqual([["made-1", "p_ada"]]);
    }
  });

  it("leaves a routine with no person in the main chat, as before", () => {
    expect(clinic(null).destinations.routine({ ...routine, resultsThreadId: null } as unknown as Routine, false)).toEqual({ threadId: "main", main: true });
  });
});
