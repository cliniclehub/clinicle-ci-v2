import { rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { beforeEach, describe, expect, it } from "vitest";

import type { WireBot } from "../../shared/wire.ts";
import { DATA_DIR } from "../config.ts";
import { closeMessageDb } from "../message-db.ts";
import type { RequestAuth } from "../request-auth.ts";
import { Store } from "../store.ts";
import type { TeamComputers } from "../team-computers.ts";
import { createSidebarSectionRoutes, storeRefusal } from "./sidebar-sections.ts";
import type { RouteContext } from "./table.ts";

beforeEach(() => {
  closeMessageDb();
  rmSync(DATA_DIR, { recursive: true, force: true });
});

describe("a department refusal the store words", () => {
  it("carries its key, with the store's English unchanged", () => {
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    store.createBot({ name: "Scout", section: "Delivery" });
    const missing = store.deleteSection("Nowhere")!;
    expect(storeRefusal(store.renameSection("Nowhere", "Elsewhere")!)).toEqual(storeRefusal(missing));
    const badName = store.renameSection("Delivery", "Bad\u0001name")!;
    expect(storeRefusal(missing)).toEqual({ error: "No such department", errorKey: "serverError.department.notFound" });
    expect(storeRefusal(badName)).toEqual({
      error: "Department name must be 1 to 60 characters without control characters", errorKey: "serverError.department.nameRule",
    });
  });

  it("stays plain English when the app has no words for it", () => {
    expect(storeRefusal("A team with that name already exists")).toEqual({ error: "A team with that name already exists" });
  });
});

describe("taking bots out of a department", () => {
  it("never sends a bot holding finance or restricted clinic data to General (spec Part E §2.2)", async () => {
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const locked = store.createBot({ name: "Doctors", section: "Doctors" });
    const plain = store.createBot({ name: "Notes", section: "Doctors" });
    const handler = createSidebarSectionRoutes({ store, teamComputers: { forSection: () => null } as unknown as TeamComputers, maxBots: 100,
      assertTeamComputerChangeIdle: () => {}, wireBot: (bot) => bot as unknown as WireBot, lockedBot: (bot) => bot.id === locked.id });
    const call = async (method: string, query: string, body?: unknown) => {
      const sent: Array<{ status: number; body: any }> = [];
      await handler({ req: {} as IncomingMessage, res: {} as ServerResponse, url: new URL(`http://localhost/api/sidebar-sections${query}`), path: "/api/sidebar-sections",
        method, auth: { kind: "loopback" } as RequestAuth, readBody: (async () => body) as RouteContext["readBody"],
        json: ((_res: ServerResponse, status: number, response: unknown) => { sent.push({ status, body: response }); }) as RouteContext["json"] });
      return sent[0]!;
    };
    const put = (removeBotIds: string[]) => call("PUT", "?section=Doctors", { addBotIds: [], removeBotIds });
    const refused = { status: 409, body: { code: "data_grant_department", errorKey: "serverError.data.grantNeedsDepartment" } };
    expect(await put([plain.id, locked.id])).toMatchObject(refused);
    expect(store.bot(plain.id)?.section).toBe("Doctors");
    expect((await put([plain.id])).status).toBe(200);
    expect(store.bot(plain.id)?.section).toBeFalsy();
    expect(store.bot(locked.id)?.section).toBe("Doctors");
    // Review 2: a department's deletion, or a "new department" with no name, would send it to General too.
    expect(await call("DELETE", "?section=Doctors")).toMatchObject(refused);
    expect(await call("POST", "", { name: "", botIds: [plain.id, locked.id] })).toMatchObject(refused);
    expect(store.bot(locked.id)?.section).toBe("Doctors");
    expect(store.sections).toContain("Doctors");
    // Into another named department is fine.
    expect((await call("POST", "", { name: "Nursing", botIds: [locked.id] })).status).toBe(200);
    expect(store.bot(locked.id)?.section).toBe("Nursing");
  });
});
