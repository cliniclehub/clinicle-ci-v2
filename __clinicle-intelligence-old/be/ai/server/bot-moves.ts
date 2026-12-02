// The server's side of moving one of its bots to another home: from My Cloud into one of its person's teams
// (shared/host/team-move.mjs runs the move), or from this computer to My Cloud (shared/host/bot-move-main.mjs). While the bot goes
// it takes no turns here and its automations are off, and which ones were on is kept, so they come back on if the move
// stops. Once it lives there the bot stays here archived, as the line that opens it there. Its routines are gone from
// here when it went into a team; a bot that went to My Cloud keeps them here switched off, and comes back as it was if
// My Cloud ends.
import type { BotMovedTo } from "../shared/wire.ts";
import type { AppTriggers } from "./app-triggers.ts";
import { MOVE_AUTOMATIONS_UNAVAILABLE } from "./move-freeze.ts";
import type { RoutineManager } from "./routines.ts";
import type { BotRecord, GroupRecord } from "./store.ts";
import type { Waits } from "./waits.ts";
import type { Webhooks } from "./webhooks.ts";

/** The "team" a bot moving from this computer to My Cloud goes to. */
export const MY_CLOUD_TEAM = "my-cloud";

export interface BotMovesDeps {
  store: { bot(id: string): BotRecord | null | undefined; patchBot(id: string, patch: Partial<BotRecord>): BotRecord | null;
    groups?: ReadonlyArray<Pick<GroupRecord, "id" | "memberIds" | "dm">>; patchGroup?(id: string, patch: { memberIds: string[] }): unknown };
  routines(): Pick<RoutineManager, "listRoutines" | "update" | "removeForBot"> | null;
  webhooks(): Pick<Webhooks, "list" | "update" | "assertAvailable"> | null;
  appEvents(): Pick<AppTriggers, "list" | "update" | "assertReachable"> | null;
  waits(): Pick<Waits, "all" | "cancel" | "cancelForBot" | "assertReachable"> | null;
  /** A turn or a routine run of this bot is going. */
  busy(botId: string): boolean;
  now?: () => number;
}

type Team = BotMovedTo["team"];
type Moved = { movedTo: Held } | { refused: string };
/** What the move switched off here, by key ("routine:<id>"), to switch back on if it stops. */
type Held = BotMovedTo & { held?: string[] };

/** Why this bot takes no turn here, or null. */
export function botMoveRefusal(bot: Pick<BotRecord, "name"> & { movedTo?: BotMovedTo } | null | undefined): string | null {
  const moved = bot?.movedTo;
  if (!moved) return null;
  return moved.state === "moved" ? `${bot!.name} lives in ${moved.team.name} now.` : `${bot!.name} is moving to ${moved.team.name}. It's ready there in a moment.`;
}

/** A turn of this bot starts here only while it is not moving or moved. */
export function assertBotHere(bot: Pick<BotRecord, "name"> & { movedTo?: BotMovedTo } | null | undefined): void {
  const said = botMoveRefusal(bot);
  if (said) throw Object.assign(new Error(said), { status: 409, code: "moved" });
}

export function createBotMoves(deps: BotMovesDeps) {
  const now = deps.now ?? Date.now;
  const automations = (botId: string) => [
    ...(deps.routines()?.listRoutines() ?? []).filter((routine) => routine.botId === botId).map((routine) => ({ key: `routine:${routine.id}`, on: routine.enabled })),
    ...(deps.webhooks()?.list() ?? []).filter((hook) => hook.botId === botId).map((hook) => ({ key: `webhook:${hook.id}`, on: hook.enabled })),
    ...(deps.appEvents()?.list() ?? []).filter((trigger) => trigger.botId === botId).map((trigger) => ({ key: `app-event:${trigger.id}`, on: trigger.enabled })),
  ];
  async function switchTo(key: string, on: boolean): Promise<void> {
    const [kind, id] = key.split(":") as [string, string];
    if (kind === "routine") deps.routines()?.update(id, { enabled: on });
    else if (kind === "webhook") await deps.webhooks()?.update(id, { enabled: on });
    else if (kind === "app-event") await deps.appEvents()?.update(id, { enabled: on });
  }
  const movedOf = (bot: BotRecord | null | undefined): Held | undefined => (bot as (BotRecord & { movedTo?: Held }) | null | undefined)?.movedTo;
  /** A promise only for waits kept elsewhere (Waits.cancelForBot). */
  const cancelWaits = (botId: string): Promise<void> | undefined => {
    const waits = deps.waits();
    if (waits?.cancelForBot) return waits.cancelForBot(botId);
    for (const wait of waits?.all() ?? []) if (wait.botId === botId) void waits!.cancel(wait.id, botId);
  };

  /** Refused while the Python app keeps some of the automations and is away: a move waits for nothing in memory. */
  const assertReachable = (...checks: Array<() => void>) => {
    try { for (const check of checks) check(); } catch { throw Object.assign(new Error(MOVE_AUTOMATIONS_UNAVAILABLE), { status: 503 }); }
  };
  const waitsReachable = () => deps.waits()?.assertReachable?.();

  /** A room some of whose bots stay goes on here without this one; one all of whose bots left is kept as it was. */
  const leaveRooms = (botId: string) => {
    for (const room of deps.store.groups ?? []) {
      if (room.dm || !room.memberIds.includes(botId)) continue;
      if (room.memberIds.every((id) => id === botId || deps.store.bot(id)?.movedTo || deps.store.bot(id)?.defaultBot)) continue;
      deps.store.patchGroup?.(room.id, { memberIds: room.memberIds.filter((id) => id !== botId) });
    }
  };

  return {
    /** The bot stops here for the move: no turns, its automations off and its waits cancelled. Busy while it answers; a
     * bot already moved stays moved. Holding it again keeps what the first hold switched off. */
    async hold(botId: string, team: Team): Promise<{ movedTo: Held } | { busy: string } | { refused: string }> {
      const bot = deps.store.bot(botId);
      if (!bot) return { refused: "This bot is no longer here." };
      if (bot.defaultBot) return { refused: `${bot.name} stays here: everyone on a team gets their own.` };
      const held = movedOf(bot);
      if (held?.state === "moved") return held.team.id === team.id ? { movedTo: held } : { refused: botMoveRefusal(bot)! };
      if (held && held.team.id !== team.id) return { refused: botMoveRefusal(bot)! };
      if (!held && deps.busy(botId)) return { busy: bot.name };
      // Before anything changes: a copy never loaded lists none of its automations, so none would be switched off.
      assertReachable(() => deps.webhooks()?.assertAvailable?.(), () => deps.appEvents()?.assertReachable?.(), waitsReachable);
      const off = held?.held ?? [];
      const next: Held = { team, state: "moving", at: held?.at ?? now(), held: off };
      deps.store.patchBot(botId, { movedTo: next } as Partial<BotRecord>);
      for (const automation of automations(botId)) {
        if (!automation.on) continue;
        // Kept before it is switched off, so a stop half-way still switches it back on.
        if (!off.includes(automation.key)) off.push(automation.key);
        deps.store.patchBot(botId, { movedTo: { ...next, held: [...off] } } as Partial<BotRecord>);
        await switchTo(automation.key, false);
      }
      const cancelled = cancelWaits(botId);
      if (cancelled) await cancelled;
      return { movedTo: movedOf(deps.store.bot(botId))! };
    },
    /** The move stopped before the bot arrived: it is here again as it was, its automations back on. */
    async release(botId: string): Promise<{ released: true } | { refused: string }> {
      const bot = deps.store.bot(botId);
      const held = movedOf(bot);
      if (!bot || !held) return { released: true };
      if (held.state === "moved") return { refused: botMoveRefusal(bot)! };
      for (const key of held.held ?? []) await switchTo(key, true);
      deps.store.patchBot(botId, { movedTo: undefined } as Partial<BotRecord>);
      return { released: true };
    },
    /** The bot lives in the team now: archived here as the line that opens it there, its routines and waits gone from here.
     * A promise only for waits kept elsewhere: the bot stays "moving" until they are cancelled. */
    moved(botId: string, team: Team): Moved | Promise<Moved> {
      const refused = { refused: "This bot is not moving to that team." };
      const answer = (): Moved => {
        const held = movedOf(deps.store.bot(botId));
        return held && held.team.id === team.id ? { movedTo: held } : refused;
      };
      const held = movedOf(deps.store.bot(botId));
      if (!held || held.team.id !== team.id) return refused;
      if (held.state === "moved") return { movedTo: held };
      const leave = () => { if (team.id === MY_CLOUD_TEAM) leaveRooms(botId); else deps.routines()?.removeForBot(botId); };
      const keep = () => deps.store.patchBot(botId, { movedTo: { ...held, state: "moved", at: now() }, hidden: true } as Partial<BotRecord>);
      if (deps.waits()?.cancelForBot) {
        assertReachable(waitsReachable);
        return cancelWaits(botId)!.then(() => { leave(); keep(); return answer(); });
      }
      leave();
      void cancelWaits(botId);
      keep();
      return answer();
    },
    /** My Cloud ended: a bot that moved there is here again as it was when it went, its automations left off. */
    back(botId: string): { released: true } | { refused: string } {
      const bot = deps.store.bot(botId);
      const held = movedOf(bot);
      if (!bot || !held) return { released: true };
      if (held.team.id !== MY_CLOUD_TEAM) return { refused: botMoveRefusal(bot)! };
      deps.store.patchBot(botId, { movedTo: undefined, hidden: false } as Partial<BotRecord>);
      return { released: true };
    },
  };
}

export type BotMoves = ReturnType<typeof createBotMoves>;
