import { describe, expect, it } from "vitest";

import type { RequestAuth } from "../request-auth.ts";
import { createClinicConversationsRoutes } from "./clinic-conversations.ts";
import type { RouteContext } from "./table.ts";

const ADMIN = { kind: "session", scopes: ["admin", "client"], session: { id: "s", email: "boss@clinic.example" } } as unknown as RequestAuth;

function list(tasks: Array<{ threadId: string; createdAt: number; updatedAt?: number }>) {
  const route = createClinicConversationsRoutes({
    on: () => true, store: () => ({ bots: [{ id: "bot", name: "Notes", tasks }] } as never), starter: () => undefined,
    personOf: () => undefined, ownerOrAdmin: () => true, personKeyOf: (email) => email,
  });
  return async (query: string) => {
    let answer: { status: number; body: any } | undefined;
    await route({ res: {}, url: new URL(`http://x/api/clinic/conversations${query}`), path: "/api/clinic/conversations", method: "GET", auth: ADMIN,
      json: (_res: unknown, status: number, body: unknown) => { answer = { status, body }; } } as unknown as RouteContext);
    return answer!;
  };
}

describe("GET /api/clinic/conversations paging", () => {
  it("pages through conversations that share a time without leaving any out", async () => {
    const tasks = [
      { threadId: "newest", createdAt: 9 },
      ...Array.from({ length: 5 }, (_, index) => ({ threadId: `same-${index}`, createdAt: 5 })),
      { threadId: "oldest", createdAt: 1 },
    ];
    const get = list(tasks);
    const seen: string[] = [];
    let query = "?limit=3";
    for (let pages = 0; pages < 10; pages += 1) {
      const { status, body } = await get(query);
      expect(status).toBe(200);
      seen.push(...(body.conversations as Array<{ threadId: string }>).map((row) => row.threadId));
      if (body.next === null) break;
      query = `?limit=3&before=${body.next}`;
    }
    expect(seen.sort()).toEqual(tasks.map((task) => task.threadId).sort());
  });

  it("keeps a page within the limit when the times differ", async () => {
    const get = list([{ threadId: "a", createdAt: 3 }, { threadId: "b", createdAt: 2 }, { threadId: "c", createdAt: 1 }]);
    const { body } = await get("?limit=2");
    expect([body.conversations.map((row: { threadId: string }) => row.threadId), body.next]).toEqual([["a", "b"], 2]);
  });
});
