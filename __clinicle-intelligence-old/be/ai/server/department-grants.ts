// A Chief already in charge of every department gets each new department too, added to its managedSections the way the
// owner's tick under "Also in charge of" adds one: the same store write, the same bot update every client sees, and a
// bot.update row in the admin activity log for the request that made the department. A Chief in charge of only some
// departments gets nothing, and the owner can untick any department afterwards. Chiefs someone owns on a Team Cloud are
// never counted (inChargeOfEvery), so this never widens what a member's Chief can reach.
//
// A bot added to a department no Chief of Staff is in charge of (made there from the Team Map, or moved there) puts the
// main Chief in charge of that department too (coverJoinedDepartment), so a team the person builds is never left outside
// the Chief's team. The Chief says so in its own chat, and the owner can untick the department in its settings.
import { AsyncLocalStorage } from "node:async_hooks";

import { botOwner } from "../shared/bot-owner.ts";
import { noticeLine } from "./chat-notices.ts";
import { hasTeamAuthority, inChargeOfEvery } from "./peer-roster.ts";
import type { BotRecord, Store } from "./store.ts";

export interface DepartmentGrant { id: string; name: string; before: string[]; after: string[] }

/** What one request's new departments gave which Chiefs, for that request's admin activity rows (server/index.ts). */
export const departmentGrants = new AsyncLocalStorage<DepartmentGrant[]>();

/** The settings page saves at most this many departments for one Chief (server/routes/bot-patch.ts). */
const MAX_MANAGED = 100;

/** Grants decided but not yet written, per store: a second department made before they land (a backup import that makes
 * one department per team it copies) still finds the Chief in charge of every department. */
const queued = new WeakMap<object, Map<string, string[]>>();

/** `added` just joined the departments. Who qualifies is read now, from the bots as they were before the write that
 * made the department (a bot made Chief by that same write does not count) with the grants still queued; the grant waits
 * until that write is done, since it may still be saving a copy of the bots, and goes only to a Chief that still
 * qualifies then. */
export function grantNewDepartments(store: Pick<Store, "sections" | "bots" | "bot" | "patchBot">, added: readonly string[]): void {
  const before = store.sections.filter((name) => !added.includes(name));
  const waiting = queued.get(store) ?? new Map<string, string[]>();
  const chiefs = store.bots.filter((bot) =>
    inChargeOfEvery({ ...bot, managedSections: [...(bot.managedSections ?? []), ...(waiting.get(bot.id) ?? [])] }, before)).map((bot) => bot.id);
  if (!chiefs.length) return;
  for (const id of chiefs) waiting.set(id, [...(waiting.get(id) ?? []), ...added]);
  queued.set(store, waiting);
  void Promise.resolve().then(() => {
    for (const id of chiefs) {
      const rest = waiting.get(id)?.filter((name) => !added.includes(name)) ?? [];
      if (rest.length) waiting.set(id, rest); else waiting.delete(id);
    }
    if (!waiting.size) queued.delete(store);
    // A department removed again since (a failed import rolls its new department back) is not granted.
    const live = added.filter((name) => store.sections.includes(name));
    const others = before.filter((name) => store.sections.includes(name));
    for (const id of live.length ? chiefs : []) {
      const chief = store.bot(id);
      if (!chief || !inChargeOfEvery(chief, others)) continue;
      const previous = [...(chief.managedSections ?? [])];
      const managedSections = [...new Set([...previous, ...live])];
      if (managedSections.length === previous.length || managedSections.length > MAX_MANAGED) continue;
      try {
        store.patchBot(chief.id, { managedSections });
        departmentGrants.getStore()?.push({ id: chief.id, name: chief.name, before: previous, after: managedSections });
      } catch (error) {
        console.warn(`[teams] Could not add the new department to ${chief.name}: ${(error as Error).message}`);
      }
    }
  });
}

const sectionKey = (section?: string): string => section?.trim() || "";

type ChiefCandidate = Pick<BotRecord, "id" | "section" | "chiefOfStaff" | "managedSections" | "hidden" | "createdBy" | "reportsTo" | "defaultBot">;

/** A Chief of Staff that answers for departments: shown, and owned by nobody (a Chief someone owns on a Team Cloud answers
 * for that person's bots only). */
const departmentChief = (bot: ChiefCandidate): boolean => bot.chiefOfStaff === true && !bot.hidden && !botOwner(bot);

/** The Chief over the whole team: the one in General, or else the only Chief there is. None when several department
 * Chiefs and no General one could each claim it. */
export function mainChief<T extends ChiefCandidate>(bots: readonly T[]): T | undefined {
  const chiefs = bots.filter(departmentChief);
  return chiefs.find((bot) => !sectionKey(bot.section)) ?? (chiefs.length === 1 ? chiefs[0] : undefined);
}

/** Departments a bot just joined, per store, waiting for the write that moved it to finish. */
const joined = new WeakMap<object, Map<string, Set<string>>>();

/** `botIds` were just made in, or moved to, `section`. Once the write is done (the request may still make one of them the
 * department's own Chief), a department that has none of its own and that no Chief is in charge of goes to the main
 * Chief, the same write and activity row as a new department; the main Chief is told in its main chat. A bot that left
 * again, was archived or is a person's own default bot is not a reason. */
export function coverJoinedDepartment(
  store: Pick<Store, "sections" | "bots" | "bot" | "patchBot" | "appendMessage">,
  section: string | undefined,
  botIds: readonly string[],
): void {
  const name = sectionKey(section);
  if (!name || !botIds.length) return;
  const waiting = joined.get(store) ?? new Map<string, Set<string>>();
  const known = waiting.get(name);
  if (known) { for (const id of botIds) known.add(id); return; }
  waiting.set(name, new Set(botIds));
  joined.set(store, waiting);
  // After grantNewDepartments' own step for the same write, so a Chief in charge of every department is found first.
  void Promise.resolve().then(() => {
    const ids = waiting.get(name) ?? new Set<string>();
    waiting.delete(name);
    if (!waiting.size) joined.delete(store);
    if (!store.sections.includes(name)) return;
    const reason = [...ids].some((id) => {
      const bot = store.bot(id);
      return bot && !bot.hidden && !bot.defaultBot?.person && sectionKey(bot.section) === name;
    });
    if (!reason || store.bots.some((bot) => departmentChief(bot) && hasTeamAuthority(bot, name))) return;
    const chief = mainChief(store.bots);
    if (!chief) return;
    const previous = [...(chief.managedSections ?? [])];
    const managedSections = [...new Set([...previous, name])];
    if (managedSections.length > MAX_MANAGED) return;
    try {
      store.patchBot(chief.id, { managedSections });
      departmentGrants.getStore()?.push({ id: chief.id, name: chief.name, before: previous, after: managedSections });
    } catch (error) {
      console.warn(`[teams] Could not put ${chief.name} in charge of ${name}: ${(error as Error).message}`);
      return;
    }
    try {
      store.appendMessage(chief.threadId, { role: "bot", kind: "text", ...noticeLine("chat.notice.chiefTookDepartment", { department: name }) });
    } catch (error) {
      console.warn(`[teams] Could not tell ${chief.name} about ${name}: ${(error as Error).message}`);
    }
  });
}
