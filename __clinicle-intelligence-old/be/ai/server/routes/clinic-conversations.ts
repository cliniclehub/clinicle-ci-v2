// GET /api/clinic/conversations (B§3.8, K11, K30): on a clinic server several people sign in to, the owner and admins see
// that each conversation exists, its bot, who started it and when, and when it last moved. Never a title, a message, a
// share list or anything said in it: every content route still answers them 404. Admin scope (not in CLIENT_ALLOW); the
// platform admin is refused (K11: not on the list of what support may see).
import type { RequestAuth } from "../request-auth.ts";
import type { Store } from "../store.ts";
import { PASS, type RouteHandler } from "./table.ts";

const BAD_QUERY = "limit must be 1 to 200; before must be a time in ms";
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;

export interface ClinicConversationsDeps {
  /** A clinic server several people sign in to; 404 anywhere else. */
  on(): boolean;
  store(): Pick<Store, "bots">;
  starter(threadId: string): string | undefined;
  /** The account a person key is; none for nobody's, a marker or a key no account has now. */
  personOf(key: string): { email: string; name: string } | undefined;
  /** The owner and active admins (K11): never staff, a head as such, or the platform admin. */
  ownerOrAdmin(auth: RequestAuth): boolean;
  personKeyOf(email: string): string;
}

export function createClinicConversationsRoutes(deps: ClinicConversationsDeps): RouteHandler {
  return async ({ res, url, path, method, auth, json }) => {
    if (path !== "/api/clinic/conversations" || method !== "GET") return PASS;
    if (!deps.on()) return json(res, 404, { error: "not found" });
    if (!deps.ownerOrAdmin(auth)) return json(res, 403, { error: "forbidden: only the clinic's owner and admins see this list" });
    const rawLimit = url.searchParams.get("limit"), rawBefore = url.searchParams.get("before");
    const limit = rawLimit === null ? DEFAULT_LIMIT : Number(rawLimit);
    const before = rawBefore === null ? Infinity : Number(rawBefore);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT || (rawBefore !== null && (!Number.isInteger(before) || before < 0))) {
      return json(res, 400, { error: BAD_QUERY });
    }
    const botId = url.searchParams.get("botId") || undefined;
    const starterEmail = url.searchParams.get("starter")?.trim().toLowerCase() || undefined;
    const starterKey = starterEmail ? deps.personKeyOf(starterEmail) : undefined;
    const rows = deps.store().bots.filter((bot) => !botId || bot.id === botId).flatMap((bot) => (bot.tasks ?? []).map((task) => {
      const key = deps.starter(task.threadId);
      const person = key ? deps.personOf(key) : undefined;
      return {
        key, threadId: task.threadId, botId: bot.id, botName: bot.name,
        starter: person ? { email: person.email, name: person.name } : null,
        createdAt: task.createdAt, lastActivityAt: task.updatedAt ?? task.createdAt,
      };
    })).filter((row) => row.lastActivityAt < before && (!starterKey || row.key === starterKey))
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt || a.threadId.localeCompare(b.threadId));
    // `next` is a time, so a page ends between two times: the rows that share the cut's time all go on this page or all
    // on the next (on this one, past the limit, only when they alone would fill it).
    let end = Math.min(limit, rows.length);
    if (end < rows.length && rows[end]!.lastActivityAt === rows[end - 1]!.lastActivityAt) {
      const cut = rows[end]!.lastActivityAt;
      while (end > 0 && rows[end - 1]!.lastActivityAt === cut) end -= 1;
      if (end === 0) while (end < rows.length && rows[end]!.lastActivityAt === cut) end += 1;
    }
    const page = rows.slice(0, end);
    const next = rows.length > end ? page[page.length - 1]!.lastActivityAt : null;
    return json(res, 200, { conversations: page.map(({ key: _key, ...row }) => row), next });
  };
}
