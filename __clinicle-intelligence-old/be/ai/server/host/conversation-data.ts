// A clinic server's Data, conversation by conversation (E§2.6, §2.7): each conversation has its own DuckDB file and sheet
// under bots/<bot>/conversations/<thread>, exports go to the conversation's own folder, and an export writes a `data.export`
// audit row. One-person servers and Team Cloud keep one database and sheet per bot, as before.
// Clinic data (E§2.5, EK-C4, merge E2/R5): a locked bot (its published SQL grant uses a finance or restricted connector)
// answers its Data tools, its governed SQL tools (sql_query, data_ask, sql_schema), its Data tab and the SQL Agent panel
// only when everyone behind the conversation (the panel: the person asking) is in its department, and a conversation that
// used such data keeps a sticky mark of that department, passed up to its parent on hand-back. Role-scoped data (SPEC-P34
// S34-1: a mapping set its asker holds only through a clinic role) keeps a sticky mark of that asker the same way, and the
// conversation's data tools then run only while that asker alone is behind it.
import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync, readdirSync } from "node:fs";

import type { AdminActionRow } from "../admin-activity.ts";
import type { DataError } from "../../shared/data-surface.ts";
import { LOCKED_TIERS } from "../../shared/clinic-data.ts";
import { lockedRefusal, lockedRefusalText, sweepClinicData, type DataRefusal } from "../data/clinic-data.ts";
import type { DataAuditAction, DataClinicDeps } from "../data/routes.ts";
import type { DataClinicLoad } from "../data/tools.ts";
import type { DataSheetRegistry } from "../data/sheet.ts";
import type { DataEngine } from "../data/types.ts";
import type { DecisionActor } from "../decision-log.ts";
import type { RequestAuth } from "../request-auth.ts";
import { USER_ERROR } from "../user-errors.ts";

export interface ConversationDataDeps {
  /** `clinicShared() && !CLOUD_TEAM`. */
  on(): boolean;
  taskWorkspacesDir: string;
  workspaceDir(botId: string): string;
  engine: Pick<DataEngine, "unavailable" | "conversationExists" | "deleteConversation" | "deleteBotDatabase">;
  sheets: Pick<DataSheetRegistry, "delete" | "for" | "acquire" | "release">;
  botName(botId: string): string | undefined;
  /** One of the bot's own conversations, or a room it is in. */
  conversationOf(botId: string, threadId: string): boolean;
  shown(auth: RequestAuth, threadId: string): boolean;
  /** The email of the person who started the conversation; undefined for nobody's (a webhook's, a room's, an old one). */
  starterEmail(threadId: string): string | undefined;
  actorFor(auth: RequestAuth): DecisionActor;
  record(row: Omit<AdminActionRow, "at">): void;
  /** A bot whose published SQL grant uses a finance or restricted connector: its department (sectionKey, "" for none) and
   * those tiers. Null for any other bot. Read live, so a tier change applies on the next call. */
  lock?(botId: string): { department: string; tiers: string[] } | null;
  /** The bot's department (sectionKey; "" for none). */
  section?(botId: string): string;
  /** The person keys behind a conversation (its starter, and its readers once shared). Null for a room, a conversation
   * that belongs to nobody (a webhook's), or a child of a shared conversation. */
  peopleBehind?(threadId: string): readonly string[] | null;
  /** An active person's departments; null for a key with no active person. */
  departmentsOf?(personKey: string): readonly string[] | null;
  /** The session's own person key; null for a local program or a paired device with no person. */
  personOf?(auth: RequestAuth): string | null;
  /** A conversation's sticky locked-data marks (its task's `lockedData`); `set` does nothing for a room. */
  marks?: {
    get(botId: string, threadId: string): readonly LockedDataMark[] | undefined;
    set(botId: string, threadId: string, marks: LockedDataMark[]): void;
  };
  /** S34-1: a conversation's sticky role-data marks (its task's `roleData`: person keys); `set` does nothing for a room. */
  roleMarks?: {
    get(botId: string, threadId: string): readonly string[] | undefined;
    set(botId: string, threadId: string, marks: string[]): void;
  };
  log?(line: string): void;
  downloads?: string;
  /** Where each bot's folder is (bots/<id>): a deleted conversation's Data goes from every bot that kept some, and the
   * retention sweep reads conversations/<thread>/sheet.json under each. */
  botsDir?: string;
}

/** The department whose finance or restricted data a conversation (or one it handed work to) used. */
export interface LockedDataMark { department: string; botId: string }

/** Marks merged by department (the first bot named for a department stays); null when nothing is new. */
export function mergeMarks(into: readonly LockedDataMark[] | undefined, add: readonly LockedDataMark[]): LockedDataMark[] | null {
  const merged = [...(into ?? [])];
  for (const mark of add) if (!merged.some((held) => held.department === mark.department)) merged.push({ department: mark.department, botId: mark.botId });
  return merged.length === (into?.length ?? 0) ? null : merged;
}

const QUERY_TOOLS = new Set(["data_sql", "data_show"]);
/** The platform's governed SQL tools that return rows or catalog values straight to the model (R5). */
export const PLATFORM_SQL_TOOLS: ReadonlySet<string> = new Set(["sql_query", "data_ask", "sql_schema"]);
const PLATFORM_QUERY_TOOLS = new Set(["sql_query", "data_ask"]);

export function createConversationData(deps: ConversationDataDeps) {
  const row = (action: DataAuditAction | "data.load" | "data.refused", botId: string, after: Record<string, string | number | string[]>, actor: DecisionActor): Omit<AdminActionRow, "at"> => ({
    category: "data", action, target: { kind: "bot", id: botId, ...(deps.botName(botId) ? { name: deps.botName(botId) } : {}) }, after, actor,
  });
  /** The person behind a bot's turn, as the audit names a person acting without a session (F15). */
  const turnActor = (threadId: string): DecisionActor => {
    const email = deps.starterEmail(threadId);
    return email ? { kind: "session", sessionId: "", label: email, email } : { kind: "loopback" };
  };

  /** E-D1 (E§2.5) for a locked bot in clinic mode; `person` adds the session's own person (the Data tab), null = none. */
  const refusalFor = (botId: string, threadId: string, person?: string | null): DataRefusal | null => {
    if (!deps.on()) return null;
    const lock = deps.lock?.(botId);
    if (!lock) return null;
    const behind = deps.peopleBehind?.(threadId) ?? null;
    const people = person === undefined ? behind : behind && person ? [...new Set([person, ...behind])] : null;
    return lockedRefusal({ locked: true, department: lock.department, people, departmentsOf: (key) => deps.departmentsOf?.(key) ?? null });
  };
  const refusedRow = (botId: string, threadId: string, refusal: DataRefusal, actor: DecisionActor) =>
    deps.record(row("data.refused", botId, { reason: refusal.code, department: refusal.department, threadId }, actor));
  const mark = (botId: string, threadId: string, add: LockedDataMark[]) => {
    if (!deps.marks || !add.length) return;
    const merged = mergeMarks(deps.marks.get(botId, threadId), add);
    if (merged) deps.marks.set(botId, threadId, merged);
  };
  const roleMark = (botId: string, threadId: string, add: readonly string[]) => {
    const held = deps.roleMarks?.get(botId, threadId) ?? [];
    const fresh = add.filter((key, index) => !held.includes(key) && add.indexOf(key) === index);
    if (fresh.length) deps.roleMarks?.set(botId, threadId, [...held, ...fresh]);
  };
  /** S34-1: a conversation holding role data is used only while everyone behind it is someone whose data it holds; a room's
   * or nobody's never is. `asker`: this call reads the asker's role data, so it marks the conversation before it starts. */
  const roleRefusal = (botId: string, threadId: string, asker: string | null): DataError | null => {
    const held = deps.roleMarks?.get(botId, threadId) ?? [];
    const behind = deps.peopleBehind?.(threadId) ?? null;
    const covered = (marks: readonly string[]) => behind !== null && behind.every((key) => marks.includes(key));
    let refused = held.length > 0 && !covered(held);
    if (!refused && asker && !held.includes(asker)) {
      roleMark(botId, threadId, [asker]);
      refused = !covered([...held, asker]);
    }
    if (!refused) return null;
    deps.record(row("data.refused", botId, { reason: "role_data_shared", threadId }, turnActor(threadId)));
    return { code: "role_data_shared", message: USER_ERROR["serverError.data.roleDataShared"] };
  };

  return {
    /** The conversation a bot's turn uses: its own database and sheet in clinic mode, the bot's elsewhere. */
    scope(threadId: string): string | undefined {
      return deps.on() ? threadId : undefined;
    },

    /**
     * Where an export may go. On a clinic server only the conversation's own folder (never Downloads, the bot's working
     * folder or its workspace, which every conversation of the bot shares); with no conversation, nowhere.
     */
    exportRoots(bot: { id: string; cwd?: string }, threadId?: string): string[] {
      if (deps.on()) return threadId ? [join(deps.taskWorkspacesDir, bot.id, threadId)] : [];
      const downloads = deps.downloads ?? join(homedir(), "Downloads");
      return [...(existsSync(downloads) ? [downloads] : []), ...(bot.cwd ? [bot.cwd] : []), deps.workspaceDir(bot.id)];
    },

    routes: {
      on: () => deps.on(),
      conversation: (auth, botId, threadId) => deps.conversationOf(botId, threadId) && deps.shown(auth, threadId),
      hasDatabase: (botId, threadId) => deps.engine.conversationExists(botId, threadId),
      locked: (botId) => Boolean(deps.lock?.(botId)),
      tiers: (botId) => deps.lock?.(botId)?.tiers ?? [],
      refusal: (auth, botId, threadId) => {
        const person = deps.personOf?.(auth) ?? null;
        const refusal = refusalFor(botId, threadId, person);
        if (!refusal) {
          // S34-1: the Data tab lists, pages and queries the loaded tables directly, so it takes the tools' role-data rule,
          // with the session's own person among those behind the conversation.
          const held = deps.on() ? deps.roleMarks?.get(botId, threadId) ?? [] : [];
          const behind = deps.peopleBehind?.(threadId) ?? null;
          if (!held.length || (person && behind && [person, ...behind].every((key) => held.includes(key)))) return null;
          deps.record(row("data.refused", botId, { reason: "role_data_shared", threadId }, deps.actorFor(auth)));
          return { roleData: true };
        }
        refusedRow(botId, threadId, refusal, deps.actorFor(auth));
        return { bot: deps.botName(botId) ?? botId, department: refusal.department };
      },
      audit: (auth, action, botId, after) => deps.record(row(action, botId, after, deps.actorFor(auth))),
    } satisfies DataClinicDeps,

    /**
     * The SQL Agent panel (R5): a person asks a bot outside any conversation, so the rule runs on that person alone. A
     * session with no person (a local program, a paired device) is nobody and is refused. Audited as data.refused.
     */
    personRefusal(auth: RequestAuth, botId: string): { bot: string; department: string } | null {
      if (!deps.on()) return null;
      const lock = deps.lock?.(botId);
      if (!lock) return null;
      const person = deps.personOf?.(auth) ?? null;
      const refusal = lockedRefusal({ locked: true, department: lock.department, people: person ? [person] : null, departmentsOf: (key) => deps.departmentsOf?.(key) ?? null });
      if (!refusal) return null;
      deps.record(row("data.refused", botId, { reason: refusal.code, department: refusal.department, surface: "panel" }, deps.actorFor(auth)));
      return { bot: deps.botName(botId) ?? botId, department: refusal.department };
    },

    /** What a bot's Data tools need in a conversation, beyond its database: the clinic rules. */
    tools: {
      /**
       * Asked on every tool call: a refusal is audited as data.refused and goes to the model as text. A call that may run on
       * a locked bot marks the conversation before it starts, so a share landing while it runs is already refused (EK-C4).
       * `roleData`: the asker whose role-scoped data this call reads (S34-1), marked the same way.
       */
      refusal(botId: string, threadId: string, roleData?: string | null): DataError | null {
        const refusal = refusalFor(botId, threadId);
        if (!refusal) {
          const lock = deps.on() ? deps.lock?.(botId) : null;
          if (lock) mark(botId, threadId, [{ department: lock.department, botId }]);
          return deps.on() ? roleRefusal(botId, threadId, roleData ?? null) : null;
        }
        refusedRow(botId, threadId, refusal, turnActor(threadId));
        return { code: "not_in_department", message: lockedRefusalText(refusal.department) };
      },
      /** S34-1 alone, before a registered API tool's call: the role-data rule, marking the conversation for `asker` first
       * (the tool is theirs). A locked bot's department rule stays the Data tools'. */
      roleRefusal(botId: string, threadId: string, asker: string | null): DataError | null {
        return deps.on() ? roleRefusal(botId, threadId, asker) : null;
      },
      /** A successful call on a locked bot marks the conversation for good (EK-C4); a query is audited without SQL or values. */
      succeeded(botId: string, threadId: string, call: { tool: string; rows?: number; target: boolean }): void {
        if (!deps.on()) return;
        const lock = deps.lock?.(botId);
        if (!lock) return;
        mark(botId, threadId, [{ department: lock.department, botId }]);
        if (QUERY_TOOLS.has(call.tool) || PLATFORM_QUERY_TOOLS.has(call.tool) || (call.tool === "data_describe" && call.target)) {
          deps.record(row("data.query", botId, { tool: call.tool, ...(call.rows === undefined ? {} : { rows: call.rows }), threadId, tiers: lock.tiers }, turnActor(threadId)));
        }
      },
      /** For the model, on a clinic server: no connection strings, and where exports go. */
      instructions(_botId: string): string {
        if (!deps.on()) return "";
        return "Database connection strings are not accepted here: database data comes only as sqlserver://NAME, from a connection an admin saved and granted this bot. Exports go to this conversation's folder.";
      },
      /** What a turn's loads report in this conversation: a `sqlserver://` copy marks and audits it in clinic mode. */
      load(botId: string, threadId: string): DataClinicLoad {
        return {
          on: deps.on(),
          loaded: (load) => {
            if (!deps.on()) return;
            // The copy itself marks a finance or restricted conversation, whatever the bot's grant says by now.
            if (LOCKED_TIERS.has(load.tier)) mark(botId, threadId, [{ department: deps.section?.(botId) ?? "", botId }]);
            deps.record(row("data.load", botId, { connection: load.connection, view: load.view, tier: load.tier, rows: load.rows, threadId }, turnActor(threadId)));
          },
          ...(deps.log ? { log: deps.log } : {}),
        };
      },
    },

    /**
     * A child conversation handed its result back: the parent, which now holds that result, takes the child's marks (its
     * role-data marks too, S34-1), so it is never shared outside those departments either (EK-C4). Rooms take none (their data calls are refused anyway).
     */
    handBack(child: { botId: string; threadId: string }, parent: { botId: string; threadId: string }): void {
      const marks = deps.marks?.get(child.botId, child.threadId);
      if (marks?.length) mark(parent.botId, parent.threadId, [...marks]);
      const roleMarks = deps.roleMarks?.get(child.botId, child.threadId);
      if (roleMarks?.length) roleMark(parent.botId, parent.threadId, roleMarks);
    },

    /** The departments a conversation must stay within, when it ever used a locked bot's data. */
    marks(botId: string, threadId: string): readonly LockedDataMark[] {
      return deps.marks?.get(botId, threadId) ?? [];
    },

    /** A bot's data_export in a conversation: a `data.export` row in clinic mode, never with the file's name (EK-C11). */
    exported(botId: string, threadId: string, exported: { format: string; bytes: number; rows?: number }): void {
      if (!deps.on()) return;
      deps.record(row("data.export", botId, { format: exported.format, ...(exported.rows === undefined ? {} : { rows: exported.rows }), bytes: exported.bytes, threadId }, turnActor(threadId)));
    },

    /**
     * The retention sweep (E§2.9, EK-C5, C7), at boot and hourly on a clinic server: a conversation that loaded clinic data
     * 7 days ago loses its whole database once idle, and its cards say so. The chat keeps what was said there.
     */
    async sweep(now = Date.now()): Promise<number> {
      // Any server: clinic data loaded without per-conversation Data (EK-C14) sits in the bot's own database.
      if (!deps.botsDir || deps.engine.unavailable() !== null) return 0;
      return sweepClinicData({
        botsDir: deps.botsDir, now,
        deleteConversation: (botId, threadId, options) => deps.engine.deleteConversation(botId, threadId, options),
        deleteBotDatabase: (botId, options) => deps.engine.deleteBotDatabase(botId, options),
        expire: (botId, threadId, restricted) => {
          const key = restricted ? "serverError.data.expired" : "serverError.data.expiredClinic";
          const sheet = deps.sheets.acquire(botId, threadId);
          try { sheet.expire({ code: "expired", message: USER_ERROR[key], errorKey: key }); } finally { deps.sheets.release(sheet); }
        },
        log: (line) => (deps.log ?? console.log)(line),
      });
    },

    /**
     * Deleted conversations take their Data with them (sheet first, then the database and the folder), from the bots named
     * and from any other bot that kept a conversations/<thread> folder (a bot that has left the room since).
     */
    forget(botIds: readonly string[], threadIds: readonly string[]): void {
      const engine = deps.engine.unavailable() === null;
      let others: string[] = [];
      try { others = deps.botsDir ? readdirSync(deps.botsDir) : []; } catch { /* no bots folder yet */ }
      const pairs = botIds.flatMap((botId) => threadIds.map((threadId) => [botId, threadId] as const));
      for (const threadId of threadIds) {
        for (const botId of others) {
          if (!botIds.includes(botId) && existsSync(join(deps.botsDir!, botId, "conversations", threadId))) pairs.push([botId, threadId]);
        }
      }
      for (const [botId, threadId] of pairs) {
        try {
          deps.sheets.delete(botId, threadId);
        } catch (error) {
          console.warn(`data: could not delete the sheet of ${botId}/${threadId}`, error);
          continue;
        }
        if (engine) void deps.engine.deleteConversation(botId, threadId, { forget: true }).catch((error) => console.warn(`data: could not delete the database of ${botId}/${threadId}`, error));
      }
    },
  };
}
