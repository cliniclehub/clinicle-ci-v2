// G3: on a clinic server department walls hold for hand-offs. A bot hands work on only to a bot the person it works for
// could use themselves (the same check a governed tool meets), with nobody proven behind the turn only to a bot anyone may
// use, and never names the bot it refused. Off a clinic nothing changes.
import { describe, expect, it } from "vitest";

import type { Principal } from "../agent-platform/principal.ts";
import { VisibleSet, type Viewer } from "../bot-visibility.ts";
import type { RosterMember } from "../peer-roster.ts";
import { createHandoffWalls } from "./handoff-walls.ts";
import { createRefusedHandoffs } from "./refused-handoffs.ts";
import { departmentWalls } from "./visibility-host.ts";

const chief = { id: "chief", name: "Chief", threadId: "t-chief", section: "", chiefOfStaff: true };
const front = { id: "front", name: "Front", threadId: "t-front", section: "" };
const invoices = { id: "invoices", name: "Invoices", threadId: "t-invoices", section: "Billing" };
const rota = { id: "rota", name: "Rota Keeper", threadId: "t-rota", section: "Ops" };
const bots = [chief, front, invoices, rota];

const PEOPLE: Record<string, { email: string; admin?: boolean; departments: string[] }> = {
  p_billingbillingbilling01: { email: "bea@clinic.example", departments: ["Billing"] },
  p_opsopsopsopsopsopsops001: { email: "otto@clinic.example", departments: ["Ops"] },
  p_adminadminadminadmin001: { email: "ada@clinic.example", admin: true, departments: [] },
};
const [BEA, OTTO, ADMIN] = Object.keys(PEOPLE) as [string, string, string];
const GONE = "p_gonegonegonegonegone001";

function world(walled = true) {
  const walls = departmentWalls({
    team: false, clinicShared: () => walled,
    departmentsOf: (email) => Object.values(PEOPLE).find((person) => person.email === email)?.departments ?? [],
    startedFor: () => false,
  });
  const level = (viewer: Viewer, botId: string) => new VisibleSet(bots, [], viewer, undefined, undefined, viewer.kind === "member" ? walls(viewer) : null).level(botId);
  const principalFor = (person: string): Principal => {
    const row = PEOPLE[person];
    return row ? { workspaceId: "w", kind: "person", id: person, email: row.email, admin: row.admin === true }
      : { workspaceId: "w", kind: "system", id: "system:inactive", email: null, admin: false };
  };
  return createHandoffWalls({ walled: () => walled, perPerson: () => walled, principalFor, level, bots: () => bots, requester: () => null });
}

const ids = (list: readonly RosterMember[]) => list.map((bot) => bot.id);

describe("G3: department walls on hand-offs", () => {
  it("a Billing person's work reaches General's and Billing's bots, never Ops'", () => {
    const walls = world();
    expect(walls.refusal(chief, rota, BEA)).toMatch(/nothing was sent/);
    expect(walls.refusal(invoices, rota, BEA)).toMatch(/nothing was sent/);
    expect(walls.refusal(chief, invoices, BEA)).toBeNull();
    expect(walls.refusal(invoices, front, BEA), "General's bots stay reachable").toBeNull();
    expect(ids(walls.within(bots, chief, BEA))).toEqual(["chief", "front", "invoices"]);
  });

  it("a person who can use the bot themselves, an Ops member or an admin, still hands work to it", () => {
    const walls = world();
    expect(walls.refusal(chief, rota, OTTO)).toBeNull();
    expect(walls.refusal(chief, invoices, OTTO)).toMatch(/nothing was sent/);
    expect(walls.refusal(chief, rota, ADMIN)).toBeNull();
    expect(walls.refusal(rota, invoices, ADMIN)).toBeNull();
  });

  it("with nobody proven behind the turn (a routine, a webhook, another app) only a bot anyone may use is reached", () => {
    const walls = world();
    expect(walls.refusal(chief, front, null)).toBeNull();
    expect(walls.refusal(chief, rota, null)).toMatch(/No person's own request/);
    expect(walls.refusal(rota, rota, null), "a bot's own thread is no hand-off").toBeNull();
    expect(walls.refusal(chief, front, GONE), "a disabled or removed account is nobody").toMatch(/nothing was sent/);
  });

  it("the refusal never names the bot behind the wall, and tells the person what happened", () => {
    const walls = world();
    for (const asker of [BEA, null]) {
      const said = walls.refusal(chief, rota, asker)!;
      expect(said).not.toMatch(/Rota|Ops/);
      expect(said).toMatch(/Tell the person|Say so/);
    }
  });

  it("a name or id only a bot behind the wall answers to is refused plainly; one an admitted bot answers to resolves as before", () => {
    const walls = world();
    expect(walls.namedRefusal(bots, chief, "Rota Keeper", BEA)).toMatch(/nothing was sent/);
    expect(walls.namedRefusal(bots, chief, "rota-keeper", BEA)).toMatch(/nothing was sent/);
    expect(walls.namedRefusal(bots, chief, "rota", BEA)).toMatch(/nothing was sent/);
    expect(walls.namedRefusal(bots, chief, "Invoices", BEA)).toBeNull();
    expect(walls.namedRefusal(bots, chief, "Nobody here", BEA)).toBeNull();
    expect(walls.namedRefusal(bots, chief, "Rota Keeper", OTTO)).toBeNull();
  });

  it("a member of the room the bot is speaking in stays reachable there, whoever the turn acts for", () => {
    const walls = world();
    const here = [chief.id, rota.id];
    for (const asker of [BEA, null]) {
      expect(walls.refusal(chief, rota, asker, here)).toBeNull();
      expect(walls.namedRefusal(bots, chief, "Rota Keeper", asker, here)).toBeNull();
      expect(ids(walls.within(bots, chief, asker, here))).toContain("rota");
      expect(walls.refusal(chief, invoices, null, here), "a bot outside that room is not").toMatch(/No person's own request/);
    }
  });

  it("a room holding a bot the person can't use is refused without naming it; one they can use all of is not", () => {
    const walls = world();
    expect(walls.roomRefusal(chief, [chief, front, invoices], BEA)).toBeNull();
    for (const asker of [BEA, null]) {
      const said = walls.roomRefusal(chief, [chief, front, rota], asker)!;
      expect(said).toMatch(/nothing was posted/);
      expect(said).not.toMatch(/Rota|Ops/);
    }
    expect(walls.roomRefusal(chief, [chief, rota], OTTO)).toBeNull();
    expect(world(false).roomRefusal(chief, [chief, rota], null)).toBeNull();
  });

  it("coordinate_bots into a room it doesn't speak in reaches every member there: refused, naming none, when one is behind the wall", () => {
    const walls = world();
    const desk = { id: "desk", memberIds: [chief.id] }, opsRoom = { id: "ops-room", memberIds: [front.id, rota.id] }, billing = { id: "billing-room", memberIds: [front.id, invoices.id] };
    for (const asker of [BEA, null]) {
      // Naming only the General member there is no way past the wall: that member's turn speaks in the room, with all of it.
      for (const source of [desk, undefined]) {
        const { refusal } = walls.coordinate(chief, ["Front"], asker, source, opsRoom);
        expect(refusal, `${asker} from ${source?.id}`).toMatch(/nothing was posted/);
        expect(refusal).not.toMatch(/Rota|Ops|Front/);
      }
    }
    expect(walls.coordinate(chief, ["Front"], BEA, desk, billing).refusal, "a room she can use all of").toBeNull();
    expect(walls.coordinate(chief, ["Front"], OTTO, desk, opsRoom).refusal).toBeNull();
    expect(walls.coordinate(chief, ["Front"], ADMIN, desk, opsRoom).refusal).toBeNull();
    // The room it speaks in keeps its members, and only there.
    expect(walls.coordinate(front, ["Rota Keeper"], null, opsRoom, opsRoom)).toEqual({ refusal: null, here: opsRoom.memberIds });
    expect(walls.coordinate(front, ["Rota Keeper"], null, opsRoom, undefined).refusal).toMatch(/nothing was sent/);
    expect(walls.coordinate(chief, ["Rota Keeper"], BEA).refusal).toMatch(/nothing was sent/);
    expect(world(false).coordinate(chief, ["Rota Keeper"], null, desk, opsRoom)).toEqual({ refusal: null, here: [] });
  });

  it("a routine's run is said to meet the wall only when the wall refused its hand-off, never for a room member it speaks beside", () => {
    const walls = world();
    const notes = createRefusedHandoffs({ bots: () => bots, runOf: () => ({ routineId: "r1", botId: "front" }), writerOf: () => undefined, askedPerson: () => null, theirOwn: () => false, inbox: () => ({ deliver: () => undefined }), language: () => undefined });
    const opsRoom = { id: "ops-room", memberIds: [front.id, rota.id] };
    // In its room Rota Keeper is admitted; the call failed for something else (a thread limit, a repeated id).
    const inRoom = walls.coordinate(front, ["Rota Keeper"], null, opsRoom, opsRoom).refusal;
    expect(inRoom).toBeNull();
    notes.settled("t", front, ["Rota Keeper"], 429, walls.isRefusal(inRoom ?? "You have already opened 4 threads this turn"));
    expect(notes.take("t")).toBeNull();
    // From its own conversation the wall itself refused it.
    const own = walls.coordinate(front, ["Rota Keeper"], null).refusal;
    notes.settled("t", front, ["Rota Keeper"], 403, walls.isRefusal(own));
    expect(notes.take("t")).toMatch(/hands work only to General/);
    expect(walls.isRefusal(walls.coordinate(chief, ["Front"], null, undefined, opsRoom).refusal)).toBe(true);
    expect(walls.isRefusal(undefined)).toBe(false);
  });

  it("off a clinic (no walls) every hand-off and roster is as before", () => {
    const walls = world(false);
    for (const asker of [BEA, null, GONE]) {
      expect(walls.refusal(chief, rota, asker)).toBeNull();
      expect(walls.namedRefusal(bots, chief, "Rota Keeper", asker)).toBeNull();
      expect(ids(walls.within(bots, chief, asker))).toEqual(ids(bots));
    }
    expect(walls.prompt()).toBe("");
    expect(walls.walled()).toBe(false);
    expect(world().prompt()).toMatch(/person you work for can use/);
    expect(world().walled()).toBe(true);
  });
});
