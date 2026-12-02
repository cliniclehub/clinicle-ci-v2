// G3 (docs/features/roles-and-access/PLAN.md): on a clinic server department walls hold for hand-offs too. A bot hands
// work on (coordinate_bots, a consult, a thread it opens on a teammate, the Chief's routing) only to a bot the person it
// works for could use themselves, since the result comes back into that person's conversation: General's bots, their own
// departments' bots, every bot for an admin. It is the one check a governed tool meets (clinic-principal.ts
// clinicBotUse over visibility-host.ts's VisibleSet), asked again at the moment of each hand-off, not only when a roster
// is listed. The person is the one the turn provably acts for (acting-person.ts requester: their own line, or work handed
// on for them). With nobody proven behind it (a routine, a webhook, another app, a turn someone else's words joined) the
// stricter rule holds: only a bot a viewer with no person may use, General's bots. Off a clinic nothing here changes.
import { atLeast, type BotAccessLevel } from "../../shared/bot-access.ts";
import type { Principal } from "../agent-platform/principal.ts";
import type { Viewer } from "../bot-visibility.ts";
import { namesTeammate, type RosterMember } from "../peer-roster.ts";
import { clinicBotUse, viewerOfPrincipal } from "./clinic-principal.ts";
import { NO_PERSON } from "./visibility-host.ts";

export interface HandoffWallsDeps {
  /** Department walls are on: a clinic server several people sign in to, never a Team Cloud (visibility-host.ts
   * departmentWalls). */
  walled(): boolean;
  /** Conversations are each person's (index.ts perPerson). */
  perPerson(): boolean;
  /** A person key as a principal (clinic-principal.ts personFor): a disabled or removed account is nobody. */
  principalFor(person: string): Principal;
  /** What this viewer may do with the bot (visibility-host.ts visibleTo(viewer).level). */
  level(viewer: Viewer, botId: string): BotAccessLevel;
  /** Every bot (store.bots). */
  bots(): readonly Pick<RosterMember, "id" | "name" | "hidden">[];
  /** The person key a turn provably acts for (acting-person.ts requester), or null. */
  requester(threadId: string, generation?: string): string | null;
  /** S-3: an address's viewer from that clinic person's permissions (access-host.ts viewerKindOf). */
  viewerKind?(email: string): Viewer["kind"] | null;
  /** Whether this viewer sees the room (visibility-host.ts visibleTo(viewer).group): S-6, a bot given to the person by
   * itself never opens a room. */
  group?(viewer: Viewer, roomId: string): boolean;
}

/** No name: the bot behind the wall stays out of sight, in the bot's words and the person's. */
export const WALLED_HANDOFF = "That teammate is not one the person you are working for can use, so nothing was sent. Tell the person in one plain sentence: \"I can't pass this on: that teammate isn't one you have access to.\" Do not name that teammate, and never use computer control to get around this.";
export const WALLED_UNPROVEN = "No person's own request is behind this work, so it can go only to a General (clinic-wide) teammate, and nothing was sent. Say so plainly, without naming that teammate, and never use computer control to get around this.";
const WALLED_PROMPT = " On this clinic server you can hand work only to the teammates the person you work for can use; the roster and list_bots show exactly those.";

export const WALLED_ROOM = "That room holds a teammate the person you are working for can't use, so nothing was posted. Tell the person in one plain sentence that you can't post there for them, without naming the room's members, and never use computer control to get around this.";
export const WALLED_ROOM_UNPROVEN = "No person's own request is behind this work, so it can be posted only into a room whose teammates are all General (clinic-wide) ones, and nothing was posted. Say so plainly, without naming the room's members, and never use computer control to get around this.";

type Member = Pick<RosterMember, "id">;
type Room = { id: string; memberIds: readonly string[] };
const REFUSALS: ReadonlySet<unknown> = new Set([WALLED_HANDOFF, WALLED_UNPROVEN, WALLED_ROOM, WALLED_ROOM_UNPROVEN]);

export function createHandoffWalls(deps: HandoffWallsDeps) {
  const usable = clinicBotUse({ active: deps.walled, perPerson: deps.perPerson, level: deps.level, ...(deps.viewerKind ? { viewerKind: deps.viewerKind } : {}) });
  /** `asker`: the person key the turn acts for, or null. A bot's own thread is no hand-off. `here`: the members of the
   * room the bot is speaking in, everyone's there (a room is shown only to people who see all its bots). */
  function admits(from: Member, target: Member, asker: string | null, here: readonly string[] = []): boolean {
    if (!deps.walled() || target.id === from.id || here.includes(target.id)) return true;
    return asker ? usable(deps.principalFor(asker), target.id) : atLeast(deps.level(NO_PERSON, target.id), "chat");
  }
  function refusal(from: Member, target: Member, asker: string | null, here: readonly string[] = []): string | null {
    return admits(from, target, asker, here) ? null : asker ? WALLED_HANDOFF : WALLED_UNPROVEN;
  }
  function namedRefusal(bots: readonly Pick<RosterMember, "id" | "name" | "hidden">[], from: Member, raw: string, asker: string | null, here: readonly string[] = []): string | null {
    if (!deps.walled()) return null;
    const named = bots.filter((bot) => bot.id !== from.id && !bot.hidden && namesTeammate(bot, raw));
    const walled = named.find((bot) => !admits(from, bot, asker, here));
    return walled && named.every((bot) => !admits(from, bot, asker, here)) ? refusal(from, walled, asker, here) : null;
  }
  function roomRefusal(from: Member, members: readonly Member[], asker: string | null): string | null {
    return members.every((member) => admits(from, member, asker)) ? null : asker ? WALLED_ROOM : WALLED_ROOM_UNPROVEN;
  }
  function roomWall(from: Member, room: Room, asker: string | null): string | null {
    const refused = roomRefusal(from, deps.bots().filter((bot) => room.memberIds.includes(bot.id)), asker);
    if (refused || !asker || !deps.group || !deps.walled()) return refused;
    // S-6: the room itself must be one the person sees, which a bot given to them by itself does not make it.
    return deps.group(viewerOfPrincipal(deps.principalFor(asker), deps.perPerson(), deps.viewerKind), room.id) ? null : WALLED_ROOM;
  }
  return {
    admits,
    refusal,
    /** The bots a roster may name to `from` for this person: never one it could not hand work to. */
    within<T extends Member>(bots: readonly T[], from: Member, asker: string | null, here: readonly string[] = []): T[] {
      return deps.walled() ? bots.filter((bot) => admits(from, bot, asker, here)) : [...bots];
    },
    /** `raw` (an id or a name as a bot wrote it) means only bots behind the wall: the plain refusal, never "no such bot"
     * with a list of the others; null leaves the usual resolution over the bots `within` keeps. */
    namedRefusal,
    /** Words `from` would post into a room reach every member there: refused when one is a bot this person can't use. */
    roomRefusal,
    /** As roomRefusal, for a room's member ids (a member no longer there is nobody). */
    roomWall,
    /** coordinate_bots' wall, before it resolves the teammates `raws` name. Work handed into a room it does not speak in
     * reaches every member there (each one's turn then speaks in that room, with all of it), so that room is refused,
     * naming none, unless this person can use all of it. `here`: the members of the room it speaks in, when that is the
     * room it addresses. */
    coordinate(from: Member, raws: readonly string[], asker: string | null, source?: Room, destination?: Room): { refusal: string | null; here: readonly string[] } {
      const here = source && destination?.id === source.id ? source.memberIds : [];
      const intoRoom = destination && destination.id !== source?.id ? roomWall(from, destination, asker) : null;
      return { refusal: intoRoom ?? raws.map((raw) => namedRefusal(deps.bots(), from, raw, asker, here)).find(Boolean) ?? null, here };
    },
    /** This refusal is the wall's own (refused-handoffs.ts says so in a routine's run), not some other 4xx. */
    isRefusal(text: unknown): boolean {
      return REFUSALS.has(text);
    },
    /** Who a turn provably acts for. */
    asker(threadId: string, generation?: string): string | null {
      return deps.requester(threadId, generation);
    },
    /** A walled clinic's turns carry OMB_DEPARTMENT_WALLS (agents-catalog-profile.ts), every other server's env stays as it was. */
    env(): { OMB_DEPARTMENT_WALLS?: "1" } {
      return deps.walled() ? { OMB_DEPARTMENT_WALLS: "1" } : {};
    },
    /** Department walls are on (a clinic server, never a Team Cloud). */
    walled(): boolean {
      return deps.walled();
    },
    /** For a bot's system prompt on a walled clinic. */
    prompt(): string {
      return deps.walled() ? WALLED_PROMPT : "";
    },
  };
}

export type HandoffWalls = ReturnType<typeof createHandoffWalls>;
