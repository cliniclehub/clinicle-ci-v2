// Every error is `{ error: DataError }`.
import type { ServerResponse } from "node:http";
import { z } from "zod";

import { DATA_LIMITS, type DataError, type DataErrorCode } from "../../shared/data-surface.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteContext, type RouteHandler } from "../routes/table.ts";
import { USER_ERROR, userError } from "../user-errors.ts";
import { CONVERSATION_ID } from "./paths.ts";
import type { DataSheetRegistry } from "./sheet.ts";
import { cancelCardRun, exportData, renderCard, resultRelation, showCard, toDataError, type DataContext } from "./tools.ts";
import { DataFailure, type ChartCompiler, type ChartRenderer, type DataEngine, type VegaLiteValidator } from "./types.ts";

export interface DataRouteDeps {
  bot(id: string): { id: string; cwd?: string } | null | undefined;
  engine: Pick<DataEngine, "unavailable" | "forBot">;
  sheets: Pick<DataSheetRegistry, "acquire" | "release">;
  compileChart: ChartCompiler;
  validateVegaLite: VegaLiteValidator;
  renderer: ChartRenderer;
  /** With `threadId` (a clinic server), only that conversation's folder. */
  exportRoots(bot: { id: string; cwd?: string }, threadId?: string): string[];
  /** A clinic server (E§2.6): every route acts on one conversation's own database and sheet, named by `?threadId=`. */
  clinic?: DataClinicDeps;
}

export type DataAuditAction = "data.export" | "data.query";

export interface DataClinicDeps {
  on(): boolean;
  /** The conversation is this bot's (one of its tasks, or a room it is in) and `auth` may read it. */
  conversation(auth: RequestAuth, botId: string, threadId: string): boolean;
  /** The conversation has a database file: an empty Data tab is answered without making one. */
  hasDatabase(botId: string, threadId: string): boolean;
  /** A bot whose Data is audited query by query (one holding finance or restricted clinic data). */
  locked?(botId: string): boolean;
  /** The finance/restricted tiers a locked bot holds, named in its data.query rows. */
  tiers?(botId: string): string[];
  /**
   * E-D1 on a locked bot: the session's own person and everyone behind the conversation must be in the bot's department.
   * A refusal (already audited as data.refused) names the bot and the department; null lets the request run. `roleData`:
   * the conversation holds role-scoped data the session's person, or someone behind it, does not hold (SPEC-P34 S34-1).
   */
  refusal?(auth: RequestAuth, botId: string, threadId: string): { bot: string; department: string } | { roleData: true } | null;
  /** Writes the audit row: never SQL, values, titles or file names. */
  audit(auth: RequestAuth, action: DataAuditAction, botId: string, after: Record<string, string | number | string[]>): void;
  now?(): number;
}

/** A person paging the same table again soon is one `data.query` row, not one per scroll (EK-C12). */
export const DATA_PAGE_AUDIT_MS = 10 * 60_000;
const PAGE_AUDIT_KEYS_MAX = 5_000;

const ROUTE = /^\/api\/bots\/([\w-]+)\/data(?:\/(.+))?$/;
const CARD_ID = /^c_\d+$/;
const identifier = z.string().min(1).max(300);
const cardId = z.string().regex(CARD_ID);
const chartSpec = z.object({
  type: z.enum(["bar", "line", "area", "scatter", "histogram", "pie", "heatmap"]),
  x: z.string().max(200),
  y: z.string().max(200).optional(),
  color: z.string().max(200).optional(),
  agg: z.enum(["count", "sum", "avg", "min", "max", "median"]).optional(),
  sort: z.enum(["x", "-x", "y", "-y"]).optional(),
  limit: z.number().int().min(1).max(1000).optional(),
  stack: z.boolean().optional(),
  timeUnit: z.enum(["hour", "day", "week", "month", "quarter", "year"]).optional(),
  bins: z.number().int().min(2).max(500).optional(),
  size: z.string().max(200).optional(),
}).strict();
const pageBody = z.object({
  table: identifier.optional(),
  cardId: cardId.optional(),
  offset: z.number().int().min(0),
  limit: z.number().int().min(1).max(DATA_LIMITS.pageSize),
  sort: z.object({ column: z.string().max(300), direction: z.enum(["asc", "desc"]) }).strict().optional(),
  filter: z.string().max(200).optional(),
  filterColumn: identifier.optional(),
}).strict();
const runBody = z.object({
  sql: z.string().max(100_000),
  cardId: cardId.optional(),
  title: z.string().max(200).optional(),
  chart: chartSpec.optional(),
  vegaLite: z.record(z.string(), z.unknown()).optional(),
  live: z.boolean().optional(),
}).strict();
const cancelBody = z.object({ cardId }).strict();
const cardPatch = z.object({ title: z.string().min(1).max(200).optional(), pinned: z.boolean().optional() }).strict();
const exportBody = z.object({
  cardId: cardId.optional(),
  table: identifier.optional(),
  format: z.enum(["csv", "parquet", "xlsx", "png", "svg"]),
}).strict();

export function dataErrorStatus(code: DataErrorCode): number {
  switch (code) {
    case "invalid_input": case "data_thread_required": return 400;
    case "expired": return 410;
    case "card_not_found": case "table_not_found": case "source_not_found": return 404;
    case "write_refused": case "cancelled": return 409;
    case "not_granted": case "not_in_department": return 403;
    case "engine_unavailable": case "timeout": return 503;
    default: return 422;
  }
}

export function createDataRoutes(deps: DataRouteDeps): RouteHandler {
  const replyError = (ctx: RouteContext, error: DataError) => ctx.json(ctx.res, dataErrorStatus(error.code), { error });
  const invalid = (message: string): DataError => ({ code: "invalid_input", message });
  const pagesAudited = new Map<string, number>();
  /** True the first time this session pages `target` in `DATA_PAGE_AUDIT_MS`. */
  const pageAuditDue = (auth: RequestAuth, botId: string, threadId: string, target: string): boolean => {
    const now = deps.clinic?.now?.() ?? Date.now();
    const who = auth.kind === "session" ? `session:${auth.session.id}` : "loopback";
    const key = JSON.stringify([who, botId, threadId, target]);
    const last = pagesAudited.get(key);
    if (last !== undefined && now - last < DATA_PAGE_AUDIT_MS) return false;
    if (pagesAudited.size >= PAGE_AUDIT_KEYS_MAX) {
      for (const [old, at] of pagesAudited) if (now - at >= DATA_PAGE_AUDIT_MS) pagesAudited.delete(old);
      if (pagesAudited.size >= PAGE_AUDIT_KEYS_MAX) pagesAudited.delete(pagesAudited.keys().next().value!);
    }
    pagesAudited.delete(key);
    pagesAudited.set(key, now);
    return true;
  };

  /** Undefined means a 400 was already sent. */
  async function body<T>(ctx: RouteContext, schema: z.ZodType<T>): Promise<T | undefined> {
    let raw: unknown;
    try {
      raw = await ctx.readBody(ctx.req, 256_000);
    } catch (error) {
      replyError(ctx, invalid((error as Error).message || "The request body is not JSON."));
      return undefined;
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      replyError(ctx, invalid(parsed.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; ")));
      return undefined;
    }
    return parsed.data;
  }

  return async (ctx) => {
    const match = ROUTE.exec(ctx.path);
    if (!match) return PASS;
    const { res, method } = ctx;
    res.setHeader("cache-control", "no-store");
    const bot = deps.bot(match[1]!);
    if (!bot) return replyError(ctx, { code: "source_not_found", message: "no such bot" });
    // A clinic server: one conversation's Data, which only that conversation's readers reach (E§2.6).
    const clinic = deps.clinic?.on() ? deps.clinic : null;
    let threadId: string | undefined;
    if (clinic) {
      threadId = ctx.url.searchParams.get("threadId") ?? undefined;
      if (!threadId) {
        const key = "serverError.data.pickConversation";
        return ctx.json(res, 400, { error: { code: "data_thread_required", message: USER_ERROR[key] }, errorKey: key });
      }
      if (!CONVERSATION_ID.test(threadId) || !clinic.conversation(ctx.auth, bot.id, threadId)) {
        return replyError(ctx, { code: "source_not_found", message: "no such conversation" });
      }
      const refused = clinic.refusal?.(ctx.auth, bot.id, threadId);
      if (refused && "roleData" in refused) {
        const key = "serverError.data.roleDataShared";
        return ctx.json(res, 403, { error: { code: "role_data_shared", message: USER_ERROR[key] }, errorKey: key });
      }
      if (refused) {
        const { error, ...fields } = userError("serverError.data.notInDepartment", { bot: refused.bot, department: refused.department });
        return ctx.json(res, 403, { error: { code: "not_in_department", message: error }, ...fields });
      }
    }
    const unavailable = deps.engine.unavailable();
    if (unavailable !== null) return replyError(ctx, { code: "engine_unavailable", message: unavailable });
    const rest = match[2] ?? "";
    const [head, second, third] = rest.split("/");
    // Held for the whole request, so the registry never makes a second store for this sheet meanwhile.
    const sheet = deps.sheets.acquire(bot.id, threadId);
    // Looking at a conversation's empty Data tab makes no database file.
    if (clinic && threadId && rest === "" && method === "GET" && !clinic.hasDatabase(bot.id, threadId)) {
      deps.sheets.release(sheet);
      return ctx.json(res, 200, { sheet: sheet.sheet(), tables: [] });
    }
    const abort = new AbortController();
    res.once("close", () => { if (!res.writableEnded) abort.abort(); });
    let database: Awaited<ReturnType<DataRouteDeps["engine"]["forBot"]>>;
    try {
      database = await deps.engine.forBot(bot.id, { cwd: bot.cwd, ...(threadId ? { threadId } : {}) });
    } catch (error) {
      deps.sheets.release(sheet);
      if (error instanceof DataFailure) return replyError(ctx, error.error);
      throw error;
    }
    const context: DataContext = {
      database, sheet, compileChart: deps.compileChart, validateVegaLite: deps.validateVegaLite, renderer: deps.renderer,
      exportRoots: () => deps.exportRoots(bot, threadId), signal: abort.signal, connection: "panel", by: "person",
    };
    const audited = Boolean(clinic && threadId && clinic.locked?.(bot.id));
    const query = (tool: string, rows?: number) => {
      if (audited) clinic!.audit(ctx.auth, "data.query", bot.id, { tool, ...(rows === undefined ? {} : { rows }), threadId: threadId!, tiers: clinic!.tiers?.(bot.id) ?? [] });
    };
    try {
      if (rest === "" && method === "GET") {
        return ctx.json(res, 200, { sheet: sheet.sheet(), tables: await database.listTables() });
      }
      if (rest === "page" && method === "POST") {
        const input = await body(ctx, pageBody);
        if (!input) return;
        if (Boolean(input.table) === Boolean(input.cardId)) return replyError(ctx, invalid("Give exactly one of table or cardId."));
        let target: string;
        if (input.cardId) {
          const card = sheet.card(input.cardId);
          if (!card) return replyError(ctx, { code: "card_not_found", message: `No card ${input.cardId} on the sheet.` });
          if (!card.result) return replyError(ctx, invalid(`${card.id} has no result to page${card.error ? `: ${card.error.message}` : "."}`));
          target = resultRelation(card.result);
        } else {
          target = await database.resolveTable(input.table!);
        }
        const page = await database.page(target, { offset: input.offset, limit: input.limit, sort: input.sort, filter: input.filter, filterColumn: input.filterColumn, signal: abort.signal });
        if (audited && pageAuditDue(ctx.auth, bot.id, threadId!, target)) query("page", page.rows.length);
        return ctx.json(res, 200, page);
      }
      if (rest === "run" && method === "POST") {
        const input = await body(ctx, runBody);
        if (!input) return;
        const existing = input.cardId ? sheet.card(input.cardId) : undefined;
        const chart = input.chart ?? (input.vegaLite ? undefined : existing?.chart);
        const vegaLite = input.vegaLite ?? (chart ? undefined : existing?.vegaLite);
        const result = await showCard(context, { id: input.cardId, title: input.title, sql: input.sql, kind: chart || vegaLite ? "chart" : "table", chart, vegaLite, live: input.live });
        query("run", sheet.card(result.id)?.rowCount);
        return ctx.json(res, 200, { card: sheet.card(result.id), result });
      }
      if (rest === "cancel" && method === "POST") {
        const input = await body(ctx, cancelBody);
        if (!input) return;
        const card = sheet.card(input.cardId);
        if (!card) return replyError(ctx, { code: "card_not_found", message: `No card ${input.cardId} on the sheet.` });
        cancelCardRun(sheet, card.id);
        const cancelled = card.status === "running"
          ? sheet.updateCard(card.id, { status: "failed", error: { code: "cancelled", message: "Cancelled from the Data tab." } })
          : card;
        return ctx.json(res, 200, { card: cancelled });
      }
      if (head === "cards" && second && CARD_ID.test(second)) {
        const card = sheet.card(second);
        if (!card) return replyError(ctx, { code: "card_not_found", message: `No card ${second} on the sheet.` });
        if (!third && method === "PATCH") {
          const patch = await body(ctx, cardPatch);
          if (!patch) return;
          return ctx.json(res, 200, { card: sheet.updateCard(card.id, patch) });
        }
        if (!third && method === "DELETE") {
          cancelCardRun(sheet, card.id);
          await sheet.removeCard(card.id);
          return ctx.json(res, 200, { ok: true });
        }
        if (third === "image" && method === "GET") {
          const query = ctx.url.searchParams;
          const format = query.get("format") === "svg" ? "svg" : "png";
          const width = Number(query.get("width"));
          const scale = Number(query.get("scale"));
          const image = await renderCard(context, card, format, {
            theme: query.get("theme") === "dark" ? "dark" : "light",
            width: Number.isFinite(width) && width >= 100 && width <= 4000 ? Math.trunc(width) : undefined,
            scale: Number.isFinite(scale) && scale >= 1 && scale <= 4 ? scale : undefined,
          });
          return sendImage(res, format, image);
        }
      }
      if (head === "tables" && second && third === "stats" && method === "GET") {
        const table = await database.resolveTable(decodeURIComponent(second));
        const stats = await database.stats(table, { signal: abort.signal });
        query("stats");
        return ctx.json(res, 200, stats);
      }
      if (head === "tables" && second && third === "histogram" && method === "GET") {
        const column = ctx.url.searchParams.get("column");
        if (!column) return replyError(ctx, invalid("column is required."));
        const bins = Number(ctx.url.searchParams.get("bins"));
        const table = await database.resolveTable(decodeURIComponent(second));
        const histogram = await database.histogram(table, column, { bins: Number.isInteger(bins) && bins >= 2 && bins <= 200 ? bins : undefined, signal: abort.signal });
        query("histogram");
        return ctx.json(res, 200, histogram);
      }
      if (rest === "export" && method === "POST") {
        const input = await body(ctx, exportBody);
        if (!input) return;
        const exported = await exportData(context, { id: input.cardId, table: input.table, format: input.format });
        // Never the file's name: one a bot or person chose can name a patient (EK-C11).
        if (clinic && threadId) clinic.audit(ctx.auth, "data.export", bot.id, { format: input.format, ...(exported.rowCount === undefined ? {} : { rows: exported.rowCount }), bytes: exported.bytes, threadId });
        return ctx.json(res, 200, exported);
      }
      return replyError(ctx, { code: "invalid_input", message: `No ${method} ${ctx.path} route.` });
    } catch (error) {
      if (error instanceof DataFailure || abort.signal.aborted) return replyError(ctx, toDataError(error, undefined, abort.signal));
      throw error;
    } finally {
      deps.sheets.release(sheet);
    }
  };
}

function sendImage(res: ServerResponse, format: "png" | "svg", image: string | Buffer): void {
  const bytes = typeof image === "string" ? Buffer.from(image, "utf8") : image;
  res.writeHead(200, { "content-type": format === "svg" ? "image/svg+xml; charset=utf-8" : "image/png", "content-length": bytes.length });
  res.end(bytes);
}
