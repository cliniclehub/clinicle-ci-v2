// Clinicle support's own routes (the platform admin, made only with `openmausbot platform add`): the installation's
// health, version and counts, the audit log's metadata, the engines, bots and people as projections built field by field
// (SPEC-P34 P3 §3.3: never a soul, prompt, task title or setting value), a bot's engine and model, assigning a new owner
// from the clinic's active admins (K12) and resetting the owner's or an admin's password. Never a conversation's name, nor
// any content. Security: a platform session reaches these through PLATFORM_ROUTES (permissions/platform.ts); the handlers
// answer platform_only to everyone else. Assigning an owner and resetting a password also need a written reason (REASON_MIN..REASON_MAX characters), which
// is written, with the change, as a notice to the clinic's owner and admins (people-store.ts support notices) and never to
// the audit row: the row only says that a reason was given. The server's command line asks for none and makes no notice. A platform session reaches nothing but PLATFORM_ROUTES (permissions/platform.ts; index.ts passes
// people-host's platformRefusal as the gate's `restricted` hook).
import { z } from "zod";

import { approvalModeFor, type ApprovalMode } from "../../shared/approval-mode.ts";
import type { PlatformHealth } from "../../shared/platform-health.ts";
import { defaultBotPerson } from "../../shared/default-bot.ts";
import { adminActorLabel, botChangeRows, readAdminActivityRange, type AdminActionRow } from "../admin-activity.ts";
import { boundRetentionDays } from "../decision-log.ts";
import type { PeopleHost } from "../host/people-host.ts";
import { assignRefusal, refuse, resetRefusal, type Refusal } from "../people-rules.ts";
import { generateTemporaryPassword, PeopleError, TEMP_PASSWORD_TTL_MS, type PeopleStore, type Person } from "../people-store.ts";
import { hashPassword } from "../password-hash.ts";
import type { LoopbackTrust, RequestAuth } from "../request-auth.ts";
import { sectionKey, type BotRecord } from "../store.ts";
import { monthKey, parseUsageRange, readUsage } from "../usage-ledger.ts";
import { userError } from "../user-errors.ts";
import type { BotModelChange } from "./bot-settings.ts";
import { PASS, type RouteContext, type RouteHandler } from "./table.ts";

const RESET = /^\/api\/platform\/people\/(u_[\w-]{16})\/password-reset$/;
const MODEL = /^\/api\/platform\/bots\/([\w-]+)\/model$/;
/** Who shared which conversation, who exported what: support sees that it happened, not who or on what (S34-7). */
const UNNAMED_CATEGORIES: ReadonlySet<string> = new Set(["conversation", "data"]);
export const REASON_MIN = 10;
export const REASON_MAX = 500;
/** Every control character but tab, newline and CR, and the bidi overrides and isolates that reorder how text reads. */
const CONTROL = /(?![\t\n\r])[\p{Cc}\u202A-\u202E\u2066-\u2069]/u;
/** Room for REASON_MAX characters in any script (4 bytes each) plus the JSON around them. */
const BODY_MAX = 16_384;
/** Trimmed, REASON_MIN..REASON_MAX characters, no control or bidi-control characters (newlines and tabs are fine); null otherwise. */
const reasonOf = (raw: unknown): string | null => {
  if (typeof raw !== "string") return null;
  const reason = raw.trim();
  return reason.length >= REASON_MIN && reason.length <= REASON_MAX && !CONTROL.test(reason) ? reason : null;
};
const ownerBody = z.object({ personId: z.string().min(1).max(64), reason: z.unknown().optional() }).strict();
const resetBody = z.object({ reason: z.unknown().optional() }).strict();
const MODEL_BODY = "Send instanceId and model, and effort or variant if you like, as JSON.";
const modelBody = z.object({ instanceId: z.unknown(), model: z.unknown(), effort: z.unknown().optional(), variant: z.unknown().optional() }).strict();

export interface SupportEngine { instanceId: string; driverKind: string; displayName: string; state: string; hidden: boolean; models: number;
  /** The model ids a bot on this engine may be changed to (Support's Change engine): ids only, no label or setting. */
  modelIds: string[] }
export interface SupportBot {
  id: string; name: string; department: string; chief: boolean; personal: boolean; hidden: boolean;
  engine: { instanceId: string; model: string; effort?: string }; busy: boolean; approvalMode: ApprovalMode;
  computer: "none" | "local" | "vm" | "cloud"; createdAt: number;
}
export interface SupportPerson {
  id: string; name: string; email: string; role: Person["role"]; status: Person["status"]; lastSignInAt: number | null;
  departments: string[]; heads: string[]; clinicRoles: Array<{ id: string; name: string }>;
}

/** Wraps the Python app's forwarder (python-app): a support session's request is never forwarded, so this server's own
 * handler answers it, the one that leaves out what support may not see (usage-trace support mode, routes/access-map.ts). */
export const servedHereForSupport = (forward: RouteHandler, isPlatform: (auth: RequestAuth) => boolean): RouteHandler =>
  (ctx) => (isPlatform(ctx.auth) ? Promise.resolve(PASS) : forward(ctx));

export interface PlatformRouteDeps {
  people: PeopleStore;
  host: Pick<PeopleHost, "isPlatform" | "clinicShared" | "personOf" | "held">;
  dataDir: string;
  version: string;
  startedAt: number;
  loopbackTrust(): LoopbackTrust;
  /** Counts only: named departments, bots, and conversations over every bot. */
  counts(): { departments: number; bots: number; conversations: number };
  hash?(password: string): Promise<string>;
  now?(): number;
  record(auth: RequestAuth, row: Omit<AdminActionRow, "at" | "actor">): void;
  /** The engines as /api/health/engines reads them (index.ts describeInstances); only SupportEngine's fields are copied. */
  engines(): Promise<readonly unknown[]>;
  bots(): readonly BotRecord[];
  /** The bot's own conversation runs a turn now. */
  busy(bot: BotRecord): boolean;
  /** routes/bot-settings.ts botModelChange: the clinic's own model change, its checks and refusals. */
  changeBotModel: BotModelChange;
  /** The Health tab's checks (platform-health.ts), built from fixed values. */
  health(): Promise<PlatformHealth>;
}

const target = (person: Person) => ({ kind: "person", id: person.id, name: person.email });
const COMPUTERS: ReadonlySet<string> = new Set(["local", "vm", "cloud"]);
const supportBot = (bot: BotRecord, busy: boolean): SupportBot => ({
  id: bot.id, name: bot.name, department: sectionKey(bot.section), chief: bot.chiefOfStaff === true, personal: defaultBotPerson(bot) !== "", hidden: bot.hidden === true,
  engine: { instanceId: bot.modelSelection.instanceId, model: bot.modelSelection.model, ...(bot.modelSelection.effort ? { effort: bot.modelSelection.effort } : {}) },
  busy, approvalMode: approvalModeFor(bot), computer: bot.computer && COMPUTERS.has(bot.computer) ? bot.computer as SupportBot["computer"] : "none", createdAt: bot.createdAt,
});
const text = (value: unknown) => (typeof value === "string" ? value : "");
const supportEngine = (described: unknown): SupportEngine => {
  const one = Object(described) as Record<string, unknown>;
  const options = Object(one.models).options;
  return { instanceId: text(one.instanceId), driverKind: text(one.driverKind), displayName: text(one.displayName), state: text(Object(one.snapshot).state),
    hidden: one.hidden === true, models: Array.isArray(options) ? options.length : 0,
    modelIds: Array.isArray(options) ? options.flatMap((option) => (typeof Object(option).id === "string" ? [Object(option).id as string] : [])) : [] };
};
const summary = (person: Person | undefined) => (person ? { id: person.id, email: person.email, name: person.name, role: person.role, status: person.status } : null);

export function createPlatformRoutes(deps: PlatformRouteDeps): RouteHandler {
  const { people } = deps;
  const now = deps.now ?? Date.now;
  const hash = deps.hash ?? ((password: string) => hashPassword(password));
  const refused = (ctx: RouteContext, refusal: Refusal) => {
    const { status, ...body } = refusal;
    return ctx.json(ctx.res, status, body);
  };
  const failed = (ctx: RouteContext, status: number, key: Parameters<typeof userError>[0], code: string) => ctx.json(ctx.res, status, { ...userError(key), code });

  const noReason = (ctx: RouteContext) => failed(ctx, 400, "serverError.platform.reasonRequired", "reason_required");
  const actorEmail = (auth: RequestAuth) => (auth.kind === "session" ? deps.host.personOf(auth.session)?.email : undefined) ?? "support";

  return async (ctx) => {
    const { req, res, url, path, method, auth, json, readBody } = ctx;
    const reset = RESET.exec(path);
    const model = method === "PATCH" ? MODEL.exec(path) : null;
    const known = (method === "GET" && (path === "/api/platform/overview" || path === "/api/platform/audit" || path === "/api/platform/health")) ||
      (method === "GET" && (path === "/api/platform/engines" || path === "/api/platform/bots" || path === "/api/platform/people")) ||
      (method === "POST" && (path === "/api/platform/owner" || reset !== null)) || model !== null;
    if (!known) return PASS;
    if (!deps.host.isPlatform(auth)) return failed(ctx, 403, "serverError.platform.only", "platform_only");
    res.setHeader("cache-control", "no-store");

    if (path === "/api/platform/overview") {
      const all = people.list();
      const clinic = all.filter((person) => person.role !== "platform");
      const owner = people.owner();
      const at = new Date(now());
      const usage = readUsage(deps.dataDir, { from: new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1)), to: at });
      const priced = usage.filter((row) => typeof row.costUsd === "number");
      return json(res, 200, {
        version: deps.version, startedAt: deps.startedAt, shared: deps.host.clinicShared(), loopbackTrust: deps.loopbackTrust(),
        owner: owner ? { id: owner.id, email: owner.email, name: owner.name, lastSignInAt: owner.lastSignInAt } : null,
        admins: clinic.filter((person) => person.role === "admin")
          .map(({ id, email, name, status, lastSignInAt }) => ({ id, email, name, status, lastSignInAt })),
        counts: {
          staff: clinic.filter((person) => person.role === "staff" && person.status === "active").length,
          disabled: clinic.filter((person) => person.status === "disabled").length,
          ...deps.counts(),
        },
        usage: { month: monthKey(at), turns: usage.length, costUsd: priced.length ? priced.reduce((sum, row) => sum + (row.costUsd ?? 0), 0) : null },
        demoAccounts: all.filter((person) => person.demo).length,
      });
    }

    if (path === "/api/platform/audit") {
      const from = url.searchParams.get("from") || new Date(now() - 29 * 24 * 60 * 60_000).toISOString().slice(0, 10);
      const range = parseUsageRange(from, url.searchParams.get("to"), new Date(now()));
      if (!range) return json(res, 400, { error: "from and to must be dates (YYYY-MM-DD), from no later than to, at most a year apart" });
      const rawLimit = Number(url.searchParams.get("limit") ?? 500);
      const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 5_000) : 500;
      // Admin rows only (decision rows carry tool summaries, which are content), and never their values.
      const entries = readAdminActivityRange(deps.dataDir, range).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
        .map((row) => UNNAMED_CATEGORIES.has(row.category) ? { at: row.at, category: row.category, action: row.action }
          : { at: row.at, category: row.category, action: row.action, ...(row.target ? { target: row.target } : {}), ...(row.changed ? { changed: row.changed } : {}), actor: adminActorLabel(row.actor) });
      return json(res, 200, { entries: entries.slice(0, limit), total: entries.length, retentionDays: boundRetentionDays() });
    }

    if (path === "/api/platform/health") return json(res, 200, await deps.health());
    if (path === "/api/platform/engines") return json(res, 200, { engines: (await deps.engines()).map(supportEngine) });
    // `roster`, not `bots`: the sidebar's narrowing of a `bots` answer (bot-visibility.ts memberBody) is not for these.
    if (path === "/api/platform/bots") return json(res, 200, { roster: deps.bots().map((bot) => supportBot(bot, deps.busy(bot))) });
    if (path === "/api/platform/people") {
      const roles = people.permissions;
      return json(res, 200, { people: people.list().filter((person) => person.role !== "platform").map((person): SupportPerson => {
        const { facts } = deps.host.held(person);
        return { id: person.id, name: person.name, email: person.email, role: person.role, status: person.status, lastSignInAt: person.lastSignInAt,
          departments: [...facts.departments], heads: [...facts.heads], clinicRoles: roles.rolesOf(person.id).map((id) => ({ id, name: roles.role(id)?.name ?? id })) };
      }) });
    }
    if (model) {
      let raw: unknown;
      const invalid = () => json(res, 400, { error: MODEL_BODY, code: "invalid_body" });
      try { raw = await readBody(req, BODY_MAX); } catch { return invalid(); }
      if (!modelBody.safeParse(raw).success) return invalid();
      const changed = deps.changeBotModel(model[1]!, raw);
      if (!changed.ok) return json(res, changed.status, { ...changed.body, ...(changed.code ? { code: changed.code } : {}) });
      // As index.ts beginAdminAudit: a person's own Clinicle Intelligence is not the team's, never an admin's to read.
      if (!changed.bot.defaultBot?.person) for (const row of botChangeRows(changed.bot, { modelSelection: changed.before }, { modelSelection: changed.bot.modelSelection }, ["modelSelection"], ["modelSelection"])) deps.record(auth, row);
      return json(res, 200, { bot: supportBot(changed.bot, deps.busy(changed.bot)) });
    }

    if (path === "/api/platform/owner") {
      let raw: unknown;
      try { raw = await readBody(req, BODY_MAX); } catch { return noReason(ctx); }
      const parsed = ownerBody.safeParse(raw);
      if (!parsed.success) return failed(ctx, 400, "serverError.people.invalidBody", "invalid_body");
      const reason = reasonOf(parsed.data.reason);
      if (reason === null) return noReason(ctx);
      const person = people.get(parsed.data.personId);
      if (!person) return failed(ctx, 404, "serverError.people.notFound", "not_found");
      const refusal = assignRefusal({ kind: "platform" }, person);
      if (refusal) return refused(ctx, refusal);
      const previous = people.owner();
      try {
        // Weighed again inside the change: the person may have changed (here or in the CLI) since it was read.
        const late = people.transaction(() => {
          const fresh = people.get(person.id);
          const again = fresh ? assignRefusal({ kind: "platform" }, fresh) : refuse(409, "not_admin");
          if (again) return again;
          people.assignOwner(person.id);
          people.addSupportNotice({ action: "owner-assigned", actorEmail: actorEmail(auth), targetId: person.id, targetEmail: person.email, targetName: person.name, reason });
          return null;
        });
        if (late) return refused(ctx, late);
      } catch (error) {
        // The person changed since it was read: no longer an active admin.
        if (error instanceof PeopleError) return failed(ctx, 409, "serverError.people.notAdmin", "not_admin");
        throw error;
      }
      deps.record(auth, { category: "people", action: "clinic-owner.assign", target: target(person), before: { owner: previous?.email ?? null }, after: { owner: person.email }, changed: ["reason"] });
      return json(res, 200, { owner: summary(people.get(person.id)), previous: previous ? summary(people.get(previous.id)) : null });
    }

    let rawReset: unknown;
    try { rawReset = await readBody(req, BODY_MAX); } catch { return noReason(ctx); }
    const resetParsed = resetBody.safeParse(rawReset ?? {});
    const resetReason = resetParsed.success ? reasonOf(resetParsed.data.reason) : null;
    if (resetReason === null) return noReason(ctx);
    const person = people.get(reset![1]!);
    if (!person) return failed(ctx, 404, "serverError.people.notFound", "not_found");
    const refusal = resetRefusal({ kind: "platform" }, person);
    if (refusal) return refused(ctx, refusal);
    const temporaryPassword = generateTemporaryPassword();
    const expiresAt = now() + TEMP_PASSWORD_TTL_MS;
    const hashed = await hash(temporaryPassword);
    // Weighed again inside the change: the person may have been demoted or disabled while the password was being hashed.
    const late = people.transaction(() => {
      const fresh = people.get(person.id);
      const again = fresh ? resetRefusal({ kind: "platform" }, fresh) : refuse(403, "owner_or_admin_only");
      if (again) return again;
      people.setPassword(person.id, hashed, { mustChange: true, tempExpiresAt: expiresAt });
      people.addSupportNotice({ action: "password-reset", actorEmail: actorEmail(auth), targetId: person.id, targetEmail: person.email, targetName: person.name, reason: resetReason });
      return null;
    });
    if (late) return refused(ctx, late);
    deps.record(auth, { category: "people", action: "account.password-reset", target: target(person), changed: ["reason"] });
    return json(res, 200, { temporaryPassword, expiresAt });
  };
}
