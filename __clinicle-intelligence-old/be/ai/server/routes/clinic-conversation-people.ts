// Sharing a conversation on a clinic server several people sign in to (B§3.7, K24): GET and PUT
// /api/bots/:botId/tasks/:threadId/people. Only its starter shares it, with named colleagues who have an account here and
// can see the bot; they then read, write and answer its cards. Once shared a conversation keeps an audience of its own for
// good (conversation-people.ts), so removing everyone never makes it the starter's private chat again. A conversation that
// used a bot's finance or restricted clinic data (its sticky lockedData mark) takes new readers only from that department.
// Security invariant: only a signed-in person acts here, never a program on this computer or the platform admin. The
// visibility gate has already answered 404 for a conversation the caller can't read; the route asks again.
import { z } from "zod";

import type { AdminActionRow } from "../admin-activity.ts";
import { MAX_SHARE_PEOPLE, type ConversationPeople } from "../conversation-people.ts";
import { NO_SUCH_CONVERSATION } from "../host/team-private.ts";
import { personKey } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { BotRecord, Store } from "../store.ts";
import { userError } from "../user-errors.ts";
import { PASS, type RouteHandler } from "./table.ts";

const PEOPLE = /^\/api\/bots\/([\w-]{1,128})\/tasks\/([\w-]{1,128})\/people$/;
const BAD_BODY = `people must be a list of at most ${MAX_SHARE_PEOPLE} email addresses`;
const body = z.object({ people: z.array(z.string().trim().toLowerCase().email().max(320)).max(MAX_SHARE_PEOPLE) }).strict();

export interface ClinicPerson { email: string; name: string }

export interface ClinicConversationPeopleDeps {
  /** A clinic server several people sign in to (index.ts clinicPrivate); 404 anywhere else. */
  on(): boolean;
  store(): Pick<Store, "bot" | "taskByThread" | "patchTask">;
  people: Pick<ConversationPeople, "get" | "readers" | "sharedWith" | "share">;
  /** Whether this session reads the conversation (VisibleSet.thread). */
  sees(auth: RequestAuth, threadId: string): boolean;
  isPlatform(auth: RequestAuth): boolean;
  /** The clinic's active accounts (owner, admins, staff), never the platform admin. */
  clinicPeople(): readonly ClinicPerson[];
  /** Whether this person's own session would see the bot. */
  canSee(email: string, botId: string): boolean;
  busy(botId: string, threadId: string): boolean;
  /** Each person's copy of the bot goes out again, narrowed afresh. */
  changed(botId: string): void;
  /** One notice for one person: this conversation is now shared with them. */
  tell(person: string, bot: BotRecord, threadId: string, starterName: string, title: string): void;
  record(auth: RequestAuth, row: Omit<AdminActionRow, "at" | "actor">): void;
  /** E-C4 / EK-C4: the departments whose finance or restricted clinic data this conversation used (its task's sticky
   * lockedData); a reader added must be in every one of them. */
  lockedData?(botId: string, threadId: string): readonly { department: string; botId: string }[];
  departmentsOf?(email: string): readonly string[];
}

export function createClinicConversationPeopleRoutes(deps: ClinicConversationPeopleDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const m = PEOPLE.exec(path);
    if (!m || (method !== "GET" && method !== "PUT")) return PASS;
    if (!deps.on() || auth.kind !== "session" || deps.isPlatform(auth)) return json(res, 404, { error: "not found" });
    const store = deps.store();
    const bot = store.bot(m[1]!);
    const threadId = m[2]!;
    const task = bot ? store.taskByThread(bot.id, threadId) : undefined;
    if (!bot || !task || !deps.sees(auth, threadId)) return json(res, 404, { error: NO_SUCH_CONVERSATION });

    const everyone = deps.clinicPeople();
    const byKey = new Map(everyone.map((person) => [personKey({ id: "", email: person.email }), person]));
    const me = personKey(auth.session);
    const starter = deps.people.get(threadId);
    const mine = starter === me;
    const shown = (key: string) => {
      const person = byKey.get(key);
      return person ? { email: person.email, name: person.name } : { email: "", name: "" };
    };
    const readers = () => deps.people.sharedWith(threadId).map(shown);
    const starterPerson = starter ? shown(starter) : { email: "", name: "" };
    if (method === "GET") {
      const eligible = mine ? everyone.filter((person) => personKey({ id: "", email: person.email }) !== me && deps.canSee(person.email, bot.id))
        .map(({ email, name }) => ({ email, name })).sort((a, b) => (a.name || a.email).localeCompare(b.name || b.email)) : [];
      return json(res, 200, { starter: starterPerson, people: readers(), eligible, mine });
    }

    if (!mine) return json(res, 403, userError("serverError.share.notYours"));
    const parsed = body.safeParse(await readBody(req));
    if (!parsed.success) return json(res, 400, { error: BAD_BODY });
    const wanted = [...new Set(parsed.data.people)];
    const keys: string[] = [];
    for (const email of wanted) {
      const key = personKey({ id: "", email });
      const person = byKey.get(key);
      if (!person || key === starter) return json(res, 409, userError("serverError.share.notClinicPerson", { name: email }));
      if (!deps.canSee(person.email, bot.id)) return json(res, 409, userError("serverError.share.cantUse", { name: person.name || person.email, bot: bot.name }));
      keys.push(key);
    }
    // A conversation that used a locked bot's data goes only to people in that bot's department; removing is always fine.
    const marks = deps.lockedData?.(bot.id, threadId) ?? [];
    if (marks.length) {
      const already = new Set(deps.people.sharedWith(threadId));
      for (const key of keys) {
        if (already.has(key)) continue;
        const person = byKey.get(key)!;
        const departments = deps.departmentsOf?.(person.email) ?? [];
        const outside = marks.find((mark) => !departments.includes(mark.department));
        if (outside) {
          const holder = store.bot(outside.botId)?.name ?? outside.department;
          return json(res, 409, { ...userError("serverError.data.shareOutside", { name: person.name || person.email, department: outside.department, bot: holder }), code: "data_share_department" });
        }
      }
    }
    const before = readers().map((person) => person.email);
    // A first share moves the conversation into an audience of its own; never under a running turn.
    if (deps.people.readers(threadId) === null && deps.busy(bot.id, threadId)) return json(res, 409, userError("serverError.share.busy", { bot: bot.name }));
    const result = deps.people.share(threadId, me, keys);
    // The conversation now runs in another audience: its next turn opens a new engine session with the whole history.
    if (result.first) store.patchTask(bot.id, threadId, { rewound: true, resumeCursors: {} });
    deps.changed(bot.id);
    const starterName = starterPerson.name || starterPerson.email;
    for (const key of result.added) deps.tell(key, bot, threadId, starterName, task.title || bot.name);
    const after = readers().map((person) => person.email);
    deps.record(auth, { category: "conversation", action: "conversation.share", target: { kind: "conversation", id: threadId, name: bot.name },
      changed: [bot.id], before: { people: before }, after: { people: after } });
    return json(res, 200, { people: readers(), shared: true });
  };
}
