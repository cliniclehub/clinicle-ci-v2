// A move while the Python app writes the Knowledge Base: the app is held still (its quiesce) before this copy is frozen
// or deleted (POST /api/move/forget removes knowledge-base/ with the rest), and let go when the freeze lifts; deleting
// it is refused when the app cannot be held, as this server holds no lock of its.
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createMoveFreeze } from "../move-freeze.ts";
import { createKnowledgeHolds } from "../python-app/knowledge-writer.ts";
import { createMoveFreezeRoutes } from "./move-freeze.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("POST /api/move/forget while the Python app writes the Knowledge Base", () => {
  it("is refused, and deletes nothing; with this server the writer it goes on as before", async () => {
    const forget = async (knowledgeWriter?: "here" | "app") => {
      const dir = mkdtempSync(join(tmpdir(), "omb-forget-"));
      dirs.push(dir);
      writeFileSync(join(dir, "config.json"), "{}");
      const freeze = createMoveFreeze({ dataDir: dir });
      freeze.freeze("https://omb-t-1.fly.dev");
      let restarted = 0;
      const route = createMoveFreezeRoutes({ freeze, busy: () => null, restart: () => { restarted++; }, ...(knowledgeWriter ? { knowledgeWriter } : {}) });
      let answered: { status: number; body: unknown } | undefined;
      await route({ path: "/api/move/forget", method: "POST", url: new URL("http://127.0.0.1/api/move/forget"), req: {} as never, res: {} as never,
        auth: { kind: "loopback", scopes: ["admin"] } as never, json: (_res: unknown, status: number, value: unknown) => { answered = { status, body: value }; }, readBody: async () => ({}) } as never);
      return { answered, restarted, left: readdirSync(dir).includes("config.json") };
    };
    expect(await forget("app")).toEqual({ answered: { status: 409, body: { error: "This copy can't be deleted while the Python app writes its Knowledge Base. Restart without it, then try again." } }, restarted: 0, left: true });
    expect(await forget("here")).toEqual({ answered: { status: 200, body: { forgot: true } }, restarted: 1, left: false });
    expect(await forget()).toEqual({ answered: { status: 200, body: { forgot: true } }, restarted: 1, left: false });
  });
});

describe("a move while the Python app writes the Knowledge Base", () => {
  const setup = (knowledgeWriter: "here" | "app", quiet: (hold: boolean) => Promise<boolean>, busy: () => { name: string; what: string } | null = () => null) => {
    const dir = mkdtempSync(join(tmpdir(), "omb-move-kb-"));
    dirs.push(dir);
    writeFileSync(join(dir, "config.json"), "{}");
    const freeze = createMoveFreeze({ dataDir: dir });
    const held: boolean[] = [];
    let restarted = 0;
    const route = createMoveFreezeRoutes({
      freeze, busy: busy as never, restart: () => { restarted++; }, knowledgeWriter,
      quiesceKnowledge: async (hold) => { held.push(hold); return await quiet(hold); },
    });
    const call = async (method: string, path: string) => {
      let answered: { status: number; body: unknown } | undefined;
      await route({ path, method, url: new URL(`http://127.0.0.1${path}`), req: {} as never, res: {} as never, auth: { kind: "loopback", scopes: ["admin"] } as never,
        json: (_res: unknown, status: number, value: unknown) => { answered = { status, body: value }; }, readBody: async () => ({ cloud: "https://omb-t-1.fly.dev" }) } as never);
      return answered;
    };
    return { call, freeze, held, restarted: () => restarted, left: () => readdirSync(dir).includes("config.json") };
  };

  it("freezes only once the app has finished its writes and holds the rest, and lets them go when the freeze lifts", async () => {
    let finish!: (quiet: boolean) => void;
    const move = setup("app", (hold) => (hold ? new Promise<boolean>((resolve) => { finish = resolve; }) : Promise.resolve(true)));
    const freezing = move.call("POST", "/api/move/freeze");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(move.freeze.frozen()).toBe(false);
    finish(true);
    expect(await freezing).toEqual({ status: 200, body: { frozen: true } });
    expect([move.freeze.frozen(), move.held]).toEqual([true, [true]]);
    expect(await move.call("DELETE", "/api/move/freeze")).toEqual({ status: 200, body: { frozen: false } });
    expect(move.held).toEqual([true, false]);
  });

  it("refuses to freeze when the app did not finish in time, and lets it go when something started meanwhile", async () => {
    const slow = setup("app", async () => false);
    expect(await slow.call("POST", "/api/move/freeze")).toEqual({ status: 409, body: { error: "The Knowledge Base is still saving a change. Try again in a moment." } });
    expect([slow.freeze.frozen(), slow.held]).toEqual([false, [true, false]]);
    let calls = 0;
    const started = setup("app", async () => true, () => (calls++ === 0 ? null : { name: "Atlas", what: "a turn" }));
    expect(await started.call("POST", "/api/move/freeze")).toEqual({ status: 409, body: { error: "A bot is still working.", busy: "Atlas", what: "a turn" } });
    expect([started.freeze.frozen(), started.held]).toEqual([false, [true, false]]);
  });

  it("deletes this copy once the app holds its writes, and refuses while it cannot", async () => {
    const forgets = setup("app", async () => true);
    forgets.freeze.freeze("https://omb-t-1.fly.dev");
    expect(await forgets.call("POST", "/api/move/forget")).toEqual({ status: 200, body: { forgot: true } });
    expect([forgets.held, forgets.restarted(), forgets.left()]).toEqual([[true], 1, false]);
    const cannot = setup("app", async () => false);
    cannot.freeze.freeze("https://omb-t-1.fly.dev");
    expect((await cannot.call("POST", "/api/move/forget"))?.status).toBe(409);
    expect([cannot.restarted(), cannot.left(), cannot.held]).toEqual([0, true, [true, false]]);
    // Not a moved copy: nothing deleted, and the app let go again.
    const unmoved = setup("app", async () => true);
    expect((await unmoved.call("POST", "/api/move/forget"))?.status).toBe(409);
    expect(unmoved.held).toEqual([true, false]);
  });

  it("keeps the app held for the freeze that took, when another one's hold was not confirmed meanwhile, and lets it go once none waits", async () => {
    // The holds as python-app/index.ts wires them, over an app whose quiesce answers as scripted.
    const twice = async (confirmed: (hold: number) => boolean) => {
      const told: boolean[] = [];
      let holds = 0;
      const app = createKnowledgeHolds({
        quiesce: async (hold) => { told.push(hold); await new Promise((resolve) => setTimeout(resolve, 5)); return !hold || confirmed(holds++); },
        frozen: () => move.freeze.frozen(), log: () => {}, retryMs: [10_000],
      });
      const move = setup("app", (hold) => app.set(hold, "move"));
      const answers = await Promise.all([move.call("POST", "/api/move/freeze"), move.call("POST", "/api/move/freeze")]);
      await new Promise((resolve) => setTimeout(resolve, 50));
      app.close();
      return { statuses: answers.map((answer) => answer?.status).sort(), frozen: move.freeze.frozen(), told };
    };
    // The first hold timed out and the second was confirmed: what the app was told last is to hold.
    const one = await twice((hold) => hold !== 0);
    expect([one.statuses, one.frozen, one.told.at(-1)]).toEqual([[200, 409], true, true]);
    // The other way round: the later failure finds the copy frozen, and lets nothing go.
    const other = await twice((hold) => hold === 0);
    expect([other.statuses, other.frozen, other.told.at(-1)]).toEqual([[200, 409], true, true]);
    // Neither confirmed: nothing is frozen, and the app is let go.
    const neither = await twice(() => false);
    expect([neither.statuses, neither.frozen, neither.told.at(-1)]).toEqual([[409, 409], false, false]);
  });

  it("asks nothing of an app that does not write the store", async () => {
    const here = setup("here", async () => { throw new Error("asked"); });
    expect(await here.call("POST", "/api/move/freeze")).toEqual({ status: 200, body: { frozen: true } });
    expect(await here.call("DELETE", "/api/move/freeze")).toEqual({ status: 200, body: { frozen: false } });
    here.freeze.freeze("https://omb-t-1.fly.dev");
    expect(await here.call("POST", "/api/move/forget")).toEqual({ status: 200, body: { forgot: true } });
    expect(here.held).toEqual([]);
  });
});
