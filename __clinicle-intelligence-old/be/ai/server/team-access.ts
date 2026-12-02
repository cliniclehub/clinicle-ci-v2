// Team access (docs/agent-app/teams.md): a named department's people get its access level on the department's bots, and
// its managers at least chat. It is folded into each bot's own sharing (who it is shared with, and at what level), the
// same write the share dialog makes, so who sees the bot, whose rooms it may join and whose chats it may recall all stay
// what that sharing says (bot-visibility.ts). Nothing here reads a person's level on its own.
//
// What a team added is remembered per bot (<data dir>/team-access.json), so a person who leaves the department, or a bot
// that leaves it, loses exactly that: a level someone set by hand before stays, and one changed by hand since is left as
// they set it. General is not a team, and a person's own default bot is never shared this way.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { accessFromVisibility, levelRank, sharedLevel, visibilityFromAccess, type BotAccess, type GrantedLevel } from "../shared/bot-access.ts";
import { botOwner } from "../shared/bot-owner.ts";
import type { BotVisibility } from "../shared/wire.ts";
import { writeFileAtomic } from "./atomic.ts";
import { accessOf, sameAudience, storedVisibility } from "./bot-visibility.ts";
import type { BotRecord, Store } from "./store.ts";
import type { TeamRoles } from "./team-roles.ts";

export const TEAM_ACCESS_FILE = "team-access.json";

const level = z.enum(["view", "chat", "edit"]);
/** `level`: what the team gave; `before`: the level the person had on the bot by name before, or null for none. */
const grantSchema = z.object({ level, before: level.nullable() });
type Grant = z.infer<typeof grantSchema>;
const fileSchema = z.object({ version: z.literal(1), bots: z.record(z.string(), z.record(z.string(), grantSchema)) });

const sectionKey = (section?: string) => section?.trim() || "";

export interface TeamAccessDeps {
  dataDir: string;
  store: Pick<Store, "bots" | "bot" | "onChange">;
  roles: Pick<TeamRoles, "get" | "teamLevelFor" | "onChange">;
  /** A Team Cloud, where each person has a level on a bot. Elsewhere being shared a bot means seeing it and chatting. */
  teamCloud: boolean;
  /** Admins already edit every bot: a team never names them on one. */
  isAdmin?(email: string): boolean;
  /** Writes a Team Cloud bot's sharing, its visibility in step (routes/bot-access.ts writeAccess). */
  writeAccess(bot: BotRecord, access: BotAccess): void;
  /** Writes the visibility of a bot off a Team Cloud. */
  writeVisibility(bot: BotRecord, visibility: BotVisibility): void;
}

export function createTeamAccess(deps: TeamAccessDeps) {
  const file = join(deps.dataDir, TEAM_ACCESS_FILE);
  const ledger = new Map<string, Record<string, Grant>>();
  try {
    const parsed = fileSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    if (parsed.success) for (const [botId, grants] of Object.entries(parsed.data.bots)) ledger.set(botId, grants);
    else console.warn(`team access: ${file} is not a team access file; starting fresh`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn(`team access: ${file} is unreadable; starting fresh`);
  }
  const save = () => {
    const bots = Object.fromEntries([...ledger].filter(([, grants]) => Object.keys(grants).length).sort(([a], [b]) => a.localeCompare(b)));
    writeFileAtomic(file, `${JSON.stringify({ version: 1, bots })}\n`, { mode: 0o600 });
  };

  /** What the bot's department gives each of its people on it, by address. */
  function wanted(bot: BotRecord): Map<string, GrantedLevel> {
    const department = sectionKey(bot.section);
    const result = new Map<string, GrantedLevel>();
    if (!department || bot.defaultBot?.person) return result;
    const owner = botOwner(bot);
    for (const email of deps.roles.get(department).members) {
      if (email === owner || deps.isAdmin?.(email)) continue;
      const given = deps.roles.teamLevelFor(email, department);
      if (given) result.set(email, deps.teamCloud ? given : "chat");
    }
    return result;
  }

  /** Brings one bot's sharing in line with its department's people. True when it changed anything. */
  function settle(bot: BotRecord): boolean {
    const want = wanted(bot);
    const before = ledger.get(bot.id) ?? {};
    const grants: Record<string, Grant> = { ...before };
    // Off a Team Cloud the visibility is the whole sharing: everyone who sees a bot chats with it.
    const access = deps.teamCloud ? accessOf(bot) : accessFromVisibility(storedVisibility(bot.visibility));
    const people: BotAccess["people"] = { ...access.people };
    let changed = false;
    // A grant no longer wanted, or wanted at another level: what was there before comes back, unless someone changed it
    // by hand since (their choice stands).
    for (const [email, grant] of Object.entries(before)) {
      if (want.get(email) === grant.level) continue;
      if (people[email] === grant.level) {
        if (grant.before) people[email] = grant.before;
        else delete people[email];
        changed = true;
      }
      delete grants[email];
    }
    for (const [email, given] of want) {
      if (grants[email]) continue;
      // Already as much by name or by "everyone": nothing to add, and nothing to take back later.
      if (levelRank(sharedLevel({ everyone: access.everyone, people }, email)) >= levelRank(given)) continue;
      grants[email] = { level: given, before: people[email] ?? null };
      people[email] = given;
      changed = true;
    }
    const ledgerChanged = JSON.stringify(grants) !== JSON.stringify(before);
    if (!changed && !ledgerChanged) return false;
    const remember = (record: Record<string, Grant>) => {
      if (Object.keys(record).length) ledger.set(bot.id, record);
      else ledger.delete(bot.id);
      save();
    };
    if (changed) {
      // Until the bot write lands, the record keeps every grant it held or is about to give: a write that fails then
      // leaves a grant the next pass still knows to take back, never one nobody remembers giving.
      remember({ ...before, ...grants });
      const next: BotAccess = { everyone: access.everyone, people };
      if (deps.teamCloud) deps.writeAccess(bot, next);
      else {
        const visibility = visibilityFromAccess(next, null);
        if (!sameAudience(bot.visibility, visibility)) deps.writeVisibility(bot, visibility);
      }
    }
    remember(grants);
    return changed;
  }

  const seen = new Map<string, string>();
  /** Bots to settle once the write that announced them is done, or every bot. */
  let queued: Set<string> | "all" | null = null;
  let writing = false;

  function settleOne(bot: BotRecord): void {
    seen.set(bot.id, sectionKey(bot.section));
    try { settle(bot); } catch (error) { console.warn(`team access: could not settle ${bot.name}: ${(error as Error).message}`); }
  }
  function settleAll(): void {
    writing = true;
    try {
      for (const bot of deps.store.bots) settleOne(bot);
      // A bot that is gone keeps nothing.
      let dropped = false;
      for (const botId of ledger.keys()) if (!deps.store.bot(botId)) { ledger.delete(botId); dropped = true; }
      if (dropped) save();
    } finally {
      writing = false;
    }
  }
  /** Changes are announced in the middle of other writes (a department's rename tells its people before its bots have
   * moved): a bot is only ever written after that write is done. */
  function later(target: string | "all"): void {
    const first = queued === null;
    if (target === "all") queued = "all";
    else if (queued !== "all") {
      const bots = queued ?? new Set<string>();
      bots.add(target);
      queued = bots;
    }
    if (!first) return;
    queueMicrotask(() => {
      const work = queued;
      queued = null;
      if (work === "all") return settleAll();
      writing = true;
      try {
        for (const botId of work ?? []) {
          const bot = deps.store.bot(botId);
          // Only a bot that is new or moved department: a sharing change by hand is left as it is.
          if (bot && seen.get(bot.id) !== sectionKey(bot.section)) settleOne(bot);
        }
      } finally {
        writing = false;
      }
    });
  }

  deps.roles.onChange(() => later("all"));
  deps.store.onChange((change) => {
    if (writing) return;
    if (change.type === "bot.deleted") {
      seen.delete(change.botId);
      if (ledger.delete(change.botId)) {
        try { save(); } catch (error) { console.warn(`team access: ${(error as Error).message}`); }
      }
      return;
    }
    if (change.type === "bot") later(change.botId);
  });
  settleAll();

  return {
    settleAll,
    /** What the team gave on a bot, by address (for tests and the docs' examples). */
    granted(botId: string): Record<string, Grant> {
      return structuredClone(ledger.get(botId) ?? {});
    },
  };
}

export type TeamAccess = ReturnType<typeof createTeamAccess>;
