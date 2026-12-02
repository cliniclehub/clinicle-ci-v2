import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { BotAccess } from "../shared/bot-access.ts";
import type { BotVisibility } from "../shared/wire.ts";
import type { BotRecord, StoreChange } from "./store.ts";
import { createTeamAccess, TEAM_ACCESS_FILE } from "./team-access.ts";
import { createTeamRoles } from "./team-roles.ts";

const BOB = "bob@acme.test", CLEO = "cleo@acme.test", DAN = "dan@acme.test", ADA = "ada@acme.test", OWNER = "olive@acme.test";

let dataDir: string;
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), "omb-team-access-")); });
afterEach(() => { rmSync(dataDir, { recursive: true, force: true }); });

/** A store of plain records whose writes land at once and are announced, as Store.patchBot does. */
function world(options: { teamCloud?: boolean; bots?: Partial<BotRecord>[] } = {}) {
  const teamCloud = options.teamCloud ?? true;
  const bots: BotRecord[] = (options.bots ?? []).map((bot, index) => ({ id: `bot${index}`, name: `Bot ${index}`, ...bot }) as BotRecord);
  const listeners = new Set<(change: StoreChange) => void>();
  const emit = (change: StoreChange) => { for (const listener of listeners) listener(change); };
  const store = {
    get bots() { return bots; },
    bot: (id: string) => bots.find((bot) => bot.id === id) ?? null,
    onChange: (listener: (change: StoreChange) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
  };
  const writes: Array<{ botId: string; access?: BotAccess; visibility?: BotVisibility }> = [];
  const failNext = { access: false };
  const roles = createTeamRoles(dataDir);
  const start = () => createTeamAccess({
    dataDir, store: store as never, roles, teamCloud, isAdmin: (email) => email === ADA,
    writeAccess: (bot, access) => {
      if (failNext.access) { failNext.access = false; throw new Error("disk full"); }
      writes.push({ botId: bot.id, access }); Object.assign(bot, { access }); emit({ type: "bot", botId: bot.id });
    },
    writeVisibility: (bot, visibility) => { writes.push({ botId: bot.id, visibility }); Object.assign(bot, { visibility }); emit({ type: "bot", botId: bot.id }); },
  });
  const sync = start();
  const move = (id: string, section?: string) => { Object.assign(store.bot(id)!, { section }); emit({ type: "bot", botId: id }); };
  const add = (bot: Partial<BotRecord> & { id: string }) => { bots.push({ name: bot.id, ...bot } as BotRecord); emit({ type: "bot", botId: bot.id }); };
  const remove = (id: string) => { bots.splice(bots.findIndex((bot) => bot.id === id), 1); emit({ type: "bot.deleted", botId: id } as StoreChange); };
  const people = (id: string) => (store.bot(id)!.access as BotAccess | undefined)?.people;
  return { store, roles, sync, start, writes, move, add, remove, people, failNext };
}

const PRIVATE: BotAccess = { everyone: "none", people: {} };
/** Team access writes a bot only once the write that announced the change is done. */
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("team access on a Team Cloud", () => {
  it("gives a department's people its level on its bots, a manager at least chat, and takes exactly that back", async () => {
    const w = world({ bots: [{ id: "ledger", section: "Sales", createdBy: OWNER, access: PRIVATE }, { id: "desk", createdBy: OWNER, access: PRIVATE }] });
    w.roles.set("Sales", { members: [BOB], managers: [CLEO], access: "view" }); await tick();
    expect(w.people("ledger")).toEqual({ [BOB]: "view", [CLEO]: "chat" });
    expect(w.people("desk"), "General is not a team").toEqual({});

    w.roles.set("Sales", { members: [BOB, CLEO], managers: [CLEO], access: "edit" }); await tick();
    expect(w.people("ledger")).toEqual({ [BOB]: "edit", [CLEO]: "edit" });
    w.roles.set("Sales", { members: [CLEO], managers: [CLEO], access: "view" }); await tick();
    expect(w.people("ledger")).toEqual({ [CLEO]: "chat" });
    w.roles.set("Sales", { members: [], managers: [], access: "chat" }); await tick();
    expect(w.people("ledger")).toEqual({});
    expect(w.sync.granted("ledger")).toEqual({});
  });

  it("keeps a level set by hand: one already as high adds nothing, a lower one comes back, and a change since stands", async () => {
    const w = world({ bots: [{ id: "ledger", section: "Sales", createdBy: OWNER, access: { everyone: "none", people: { [BOB]: "edit", [CLEO]: "view" } } }] });
    w.roles.set("Sales", { members: [BOB, CLEO, DAN], managers: [], access: "chat" }); await tick();
    expect(w.people("ledger")).toEqual({ [BOB]: "edit", [CLEO]: "chat", [DAN]: "chat" });
    expect(w.sync.granted("ledger")).toEqual({ [CLEO]: { level: "chat", before: "view" }, [DAN]: { level: "chat", before: null } });
    // An admin lowers Dan by hand in the share dialog: that is their decision, so leaving the team leaves it.
    Object.assign(w.store.bot("ledger")!, { access: { everyone: "none", people: { [BOB]: "edit", [CLEO]: "chat", [DAN]: "view" } } });
    w.roles.set("Sales", { members: [], managers: [], access: "chat" }); await tick();
    expect(w.people("ledger")).toEqual({ [BOB]: "edit", [CLEO]: "view", [DAN]: "view" });
  });

  it("follows a bot that moves in or out of a department, and never touches an owner, an admin or a person's own bot", async () => {
    const w = world({ bots: [{ id: "ledger", createdBy: BOB, access: PRIVATE }, { id: "maus", section: "Sales", defaultBot: { person: DAN }, access: PRIVATE }] });
    w.roles.set("Sales", { members: [BOB, ADA, DAN, CLEO], managers: [], access: "chat" }); await tick();
    expect(w.people("maus"), "Dan's own MausBot").toEqual({});
    expect(w.people("ledger")).toEqual({});
    w.move("ledger", "Sales"); await tick();
    expect(w.people("ledger"), "Bob owns it and Ada is an admin").toEqual({ [DAN]: "chat", [CLEO]: "chat" });
    w.move("ledger", "Ops"); await tick();
    expect(w.people("ledger")).toEqual({});
    w.add({ id: "new", section: "Sales", access: PRIVATE }); await tick();
    expect(w.people("new")).toEqual({ [BOB]: "chat", [DAN]: "chat", [CLEO]: "chat" });
  });

  it("waits for a department's rename to move its bots before writing any of them", async () => {
    const w = world({ bots: [{ id: "ledger", section: "Sales", createdBy: OWNER, access: PRIVATE }] });
    w.roles.set("Sales", { members: [BOB, DAN], managers: [], access: "view" }); await tick();
    // Store.renameSection tells the department's people (roles.rename) before its bots take the new name.
    w.roles.rename("Sales", "Revenue");
    Object.assign(w.store.bot("ledger")!, { section: "Revenue" });
    const before = w.writes.length;
    await tick();
    expect(w.writes.length, "nothing written mid-rename, nothing to write after").toBe(before);
    expect(w.sync.granted("ledger")).toEqual({ [BOB]: { level: "view", before: null }, [DAN]: { level: "view", before: null } });
    w.roles.set("Revenue", { members: [BOB], managers: [], access: "view" }); await tick();
    expect(w.people("ledger")).toEqual({ [BOB]: "view" });
  });

  it("still takes a level back after a bot write that failed while removing it", async () => {
    const w = world({ bots: [{ id: "ledger", section: "Sales", createdBy: OWNER, access: PRIVATE }] });
    w.roles.set("Sales", { members: [BOB], managers: [], access: "edit" }); await tick();
    expect(w.people("ledger")).toEqual({ [BOB]: "edit" });

    w.failNext.access = true;
    w.roles.set("Sales", { members: [], managers: [], access: "edit" }); await tick();
    expect(w.people("ledger"), "the write failed, so the bot still has the level").toEqual({ [BOB]: "edit" });

    w.sync.settleAll(); await tick();
    expect(w.people("ledger"), "the next pass takes it back").toEqual({});
  });

  it("remembers what a team gave across a restart, and forgets a bot that is gone", async () => {
    const w = world({ bots: [{ id: "ledger", section: "Sales", access: { everyone: "none", people: { [BOB]: "view" } } }] });
    w.roles.set("Sales", { members: [BOB], managers: [], access: "edit" }); await tick();
    const again = w.start();
    expect(again.granted("ledger")).toEqual({ [BOB]: { level: "edit", before: "view" } });
    w.roles.set("Sales", { members: [], managers: [], access: "chat" }); await tick();
    expect(w.people("ledger")).toEqual({ [BOB]: "view" });
    w.roles.set("Sales", { members: [CLEO], managers: [], access: "chat" }); await tick();
    w.remove("ledger"); await tick();
    expect(JSON.parse(readFileSync(join(dataDir, TEAM_ACCESS_FILE), "utf8"))).toEqual({ version: 1, bots: {} });
  });

  it("writes nothing when nothing changes, and adds nobody a bot shared with everyone already serves", async () => {
    const w = world({ bots: [{ id: "open", section: "Sales", access: { everyone: "chat", people: {} } }] });
    w.roles.set("Sales", { members: [BOB], managers: [], access: "chat" }); await tick();
    w.roles.set("Sales", { members: [BOB], managers: [], access: "view" }); await tick();
    expect(w.writes).toEqual([]);
    w.roles.set("Sales", { members: [BOB], managers: [], access: "edit" }); await tick();
    expect(w.people("open")).toEqual({ [BOB]: "edit" });
  });
});

describe("team access off a Team Cloud", () => {
  it("adds a department's people to a bot only some people see, and puts it back as it was", async () => {
    const w = world({ teamCloud: false, bots: [
      { id: "admins", section: "Sales", visibility: "admins" }, { id: "listed", section: "Sales", visibility: { people: [CLEO] } },
      { id: "everyone", section: "Sales" },
    ] });
    w.roles.set("Sales", { members: [BOB], managers: [], access: "view" }); await tick();
    expect(w.store.bot("admins")!.visibility).toEqual({ people: [BOB] });
    expect(w.store.bot("listed")!.visibility).toEqual({ people: [CLEO, BOB] });
    expect(w.store.bot("everyone")!.visibility).toBeUndefined();
    expect(w.writes.every((write) => write.access === undefined), "no levels off a Team Cloud").toBe(true);
    w.roles.set("Sales", { members: [], managers: [], access: "chat" }); await tick();
    expect(w.store.bot("admins")!.visibility).toBe("admins");
    expect(w.store.bot("listed")!.visibility).toEqual({ people: [CLEO] });
  });
});
