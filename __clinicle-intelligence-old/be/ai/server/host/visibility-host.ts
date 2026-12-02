// Who sees what on this server (bot-visibility.ts): each session's viewer and its VisibleSet (cached until the next bot,
// room or conversation change), the one check every request naming a bot, conversation, room, routine or file passes, and
// the per-conversation filter a list uses. On a Team Cloud an admin is a viewer with a person too: every bot and room, but
// only their own private chats (audience.ts). On a clinic server several people sign in to, every session is its person
// (with or without an address), and a program on this computer and the platform admin are a viewer with no person.
import { basename } from "node:path";

import { baseBotId } from "../audience.ts";
import { audienceEquals, narrowestAudience, roomFeeds, routineRunVisible, routineVisible, SEES_EVERYTHING, VisibleSet, type PathSubject, type ThreadAudiences, type ThreadOwner, type Viewer, type ViewerWalls } from "../bot-visibility.ts";
import type { PersonWalls } from "../permissions/access-host.ts";
import { personKey } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { RoutineManager } from "../routines.ts";
import type { BotRecord, GroupRecord, Store } from "../store.ts";

export interface VisibilityHostDeps {
  /** index.ts's store, made after this host. */
  store(): Pick<Store, "bots" | "groups" | "bot" | "group" | "botByThread" | "groupByThread" | "patchGroup">;
  routines(): Pick<RoutineManager, "listRoutines" | "listRuns"> | null;
  /** A Team Cloud: an admin session is a person too. */
  team: boolean;
  /** Conversations are each person's: a Team Cloud, or a clinic server several people sign in to (index.ts perPerson). */
  perPerson?(): boolean;
  /** The platform admin's session (people-host.ts isPlatform): never anyone's conversations. */
  platform?(auth: RequestAuth): boolean;
  audiencesFor(viewer: Viewer): ThreadAudiences | undefined;
  /** A clinic server's department walls for a member (C§3.2), else null; they follow from the viewer's address and person,
   * which the cache key holds. An admin's are read for their unticks only (S-3). */
  walls?(viewer: Viewer): ViewerWalls | null;
  /** S-3: a clinic person session's viewer from the person's permissions, never from the request's scopes (the gate may
   * have raised them for one route); null for every other credential, which keeps its scopes' viewer. */
  viewerKind?(auth: RequestAuth): Viewer["kind"] | null;
  /** Changes whenever something a cached VisibleSet depends on outside the store does (a bot's published audience,
   * its access teams); a new stamp drops every cached set and calls `restamped`. Read at most once a second (`now`),
   * or at once after `recheckStamp`. */
  stamp?(): string;
  restamped?(): void;
  now?(): number;
  threadsReferencing(name: string): readonly string[];
}

/** index.ts's walls: on a clinic server several people sign in to (never a Team Cloud, K34) a member sees the bots of the
 * departments they are in, and their own conversations with any other (the own-thread exception, C§3.2). */
export function departmentWalls(deps: {
  team: boolean;
  clinicShared(): boolean;
  departmentsOf(email: string): Iterable<string>;
  startedFor(threadId: string, person: string): boolean;
  /** Whether a bot's active published audience (agent-platform config.access) admits this member; true for a bot
   * with no active publication. The same rule the platform's `usable` hook meets, so a bot's list and its use agree. */
  audience?(viewer: Viewer, botId: string): boolean;
  /** S-3, S-6: the walls the permissions of the clinic person with this address give (access-host.ts wallsOf); null, as
   * for an address no person has: the departments they are in. */
  access?(email: string): PersonWalls | null;
}): (viewer: Viewer) => ViewerWalls | null {
  return (viewer) => {
    if (deps.team || !deps.clinicShared()) return null;
    const access = viewer.email ? deps.access?.(viewer.email) : null;
    return {
      departments: new Set(access ? access.departments : deps.departmentsOf(viewer.email ?? "")),
      ownThread: (threadId) => viewer.person !== undefined && deps.startedFor(threadId, viewer.person),
      ...(deps.audience ? { audience: (botId: string) => deps.audience!(viewer, botId) } : {}),
      ...(access ? { allDepartments: access.allDepartments, general: access.general, allowed: access.allowed, denied: access.denied, unusable: access.unusable, roomDepartments: access.roomDepartments, roomGeneral: access.roomGeneral } : {}),
    };
  };
}

/** K5 a: a clinic server's loopback caller, whatever its trust (a bot's shell), and its platform admin; on a clinic, also
 * whom a hand-off with nobody proven behind it is for (handoff-walls.ts). */
export const NO_PERSON: Viewer = { kind: "member" };

export function createVisibilityHost(deps: VisibilityHostDeps) {
  const store = { get bots() { return deps.store().bots; }, get groups() { return deps.store().groups; }, bot: (id: string) => deps.store().bot(id),
    group: (id: string) => deps.store().group(id), botByThread: (id: string) => deps.store().botByThread(id), groupByThread: (id: string) => deps.store().groupByThread(id) };
  const perPerson = () => deps.team || deps.perPerson?.() === true;
  function viewerFor(auth: RequestAuth): Viewer {
    const clinic = !deps.team && perPerson();
    if (auth.kind === "loopback") return clinic ? NO_PERSON : SEES_EVERYTHING;
    if (clinic && deps.platform?.(auth)) return NO_PERSON;
    // Security invariant: on a clinic server every session is its own person, so two without an address never share one.
    const person = clinic ? { person: personKey(auth.session) } : {};
    const kind = (clinic ? deps.viewerKind?.(auth) : null) ?? (auth.scopes.includes("admin") ? "all" : "member");
    if (kind === "all") return perPerson() ? { kind: "all", email: auth.session.email ?? "", ...person } : SEES_EVERYTHING;
    return { kind: "member", ...(auth.session.email ? { email: auth.session.email } : {}), ...person };
  }

  const threadOwners = new Map<string, ThreadOwner | null>();
  const visibleSets = new Map<string, VisibleSet>();
  function threadOwner(threadId: string): ThreadOwner | undefined {
    let owner = threadOwners.get(threadId);
    if (owner === undefined) {
      const bot = store.botByThread(threadId);
      const group = bot ? undefined : store.groupByThread(threadId);
      owner = bot ? { bot: bot.id } : group ? { group: group.id } : null;
      if (threadOwners.size >= 20_000) threadOwners.clear();
      threadOwners.set(threadId, owner);
    }
    return owner ?? undefined;
  }
  let lastStamp: string | undefined, stampedAt = -Infinity;
  const now = deps.now ?? Date.now;
  /** The hot path stays a Map lookup: the stamp is read once a second at most. */
  function checkStamp(): void {
    if (!deps.stamp) return;
    const at = now();
    if (at - stampedAt < 1_000) return;
    stampedAt = at;
    const stamp = deps.stamp();
    if (stamp === lastStamp) return;
    const was = lastStamp;
    lastStamp = stamp;
    visibleSets.clear();
    if (was !== undefined) deps.restamped?.();
  }
  /** After a write that may move the stamp (a publish, an access team): read it on the next visibleTo. */
  function recheckStamp(): void {
    stampedAt = -Infinity;
  }
  function visibleTo(viewer: Viewer): VisibleSet {
    checkStamp();
    const key = `${viewer.kind === "all" ? (viewer.email === undefined ? "*" : `admin:${viewer.email.trim().toLowerCase()}`) : `member:${viewer.email?.trim().toLowerCase() ?? ""}`}|${viewer.person ?? ""}`;
    let set = visibleSets.get(key);
    if (!set) {
      set = new VisibleSet(store.bots, store.groups, viewer, threadOwner, deps.audiencesFor(viewer), deps.walls?.(viewer));
      if (visibleSets.size >= 1_000) visibleSets.clear();
      visibleSets.set(key, set);
    }
    return set;
  }
  /** Cached until the next bot, room or thread change (store.onChange). */
  function forgetVisibility(): void {
    threadOwners.clear();
    visibleSets.clear();
  }
  /** Whether a list row about this conversation may go to this session: on a Team Cloud someone else's private chat never. */
  const threadShown = (auth: RequestAuth) => {
    const visible = visibleTo(viewerFor(auth));
    return (threadId: string) => !visible.hides(threadId);
  };

  const attachmentThreads = new Map<string, { at: number; threads: readonly string[] }>();
  function threadsUsingAttachment(name: string): readonly string[] {
    const cached = attachmentThreads.get(name);
    if (cached && Date.now() - cached.at < 60_000) return cached.threads;
    const threads = deps.threadsReferencing(name);
    if (attachmentThreads.size >= 2_000) attachmentThreads.clear();
    attachmentThreads.set(name, { at: Date.now(), threads });
    return threads;
  }

  /** On a Team Cloud a file a routine carries is refused when only routines hidden from the viewer use it and no
   * conversation they read does. */
  function routineFileShown(name: string, visible: VisibleSet): boolean {
    if (!visible.filtersThreads) return true;
    const users = (deps.routines()?.listRoutines() ?? []).filter((routine) => routine.attachments?.some((file) => basename(file.path) === name));
    return !users.length || users.some((routine) => routineVisible(routine, visible)) || threadsUsingAttachment(name).some((threadId) => visible.thread(threadId));
  }

  /** The one visibility check every member request naming a subject passes through (a team's admin's too). */
  function subjectVisible(subject: PathSubject, visible: VisibleSet): boolean {
    switch (subject.kind) {
      case "bot": {
        // Security invariant: on a Team Cloud a bot hidden from the viewer and an id no bot has are refused here alike,
        // before any route can answer them differently.
        const bot = store.bot(subject.id) ?? (perPerson() ? store.bot(baseBotId(subject.id)) : undefined);
        return bot ? visible.bot(bot.id) : !perPerson();
      }
      case "thread":
        return !threadOwner(subject.id) || visible.thread(subject.id);
      case "group":
        return !store.group(subject.id) || visible.group(subject.id);
      case "routine": {
        const routine = deps.routines()?.listRoutines().find((candidate) => candidate.id === subject.id);
        return !routine || routineVisible(routine, visible);
      }
      case "routine-run": {
        const run = deps.routines()?.listRuns().find((candidate) => candidate.id === subject.id);
        return !run || routineRunVisible(run, visible);
      }
      case "attachment":
        return visible.attachment(subject.name, threadsUsingAttachment) && routineFileShown(subject.name, visible);
    }
  }

  /** A member may schedule a routine only for a bot or room they can see. */
  function hiddenRoutineTarget(body: unknown, visible: VisibleSet): string | null {
    if (visible.everything || !body || typeof body !== "object") return null;
    const { botId, groupId } = body as { botId?: unknown; groupId?: unknown };
    if (typeof botId === "string" && store.bot(botId) && !visible.bot(botId)) return "no such bot";
    if (typeof groupId === "string" && store.group(groupId) && !visible.group(groupId)) return "no such channel";
    return null;
  }

  function roomMemberAudiences(group: GroupRecord): unknown[] {
    return group.memberIds.flatMap((id) => {
      const member = store.bot(id);
      return member ? [member.visibility] : [];
    });
  }
  function roomFeedsBot(group: GroupRecord, bot: Pick<BotRecord, "visibility">): boolean {
    return roomFeeds([...roomMemberAudiences(group), group.audienceFloor], bot.visibility);
  }
  /** A room's floor stays at the narrowest audience it ever had, set before a restricted bot can leave; only an admin's
   * explicit reset widens it. */
  function settleRoomFloor(group: GroupRecord): void {
    if (group.dm) return;
    const next = narrowestAudience([group.audienceFloor, ...roomMemberAudiences(group)]);
    if (audienceEquals(next, group.audienceFloor)) return;
    deps.store().patchGroup(group.id, { audienceFloor: next === "everyone" ? undefined : next });
  }

  return { viewerFor, threadOwner, visibleTo, forgetVisibility, recheckStamp, threadShown, subjectVisible, hiddenRoutineTarget, roomFeedsBot, roomMemberAudiences, settleRoomFloor };
}
