// What a head of department may do to bots (C§3.4): make and set up the bots of the departments they head, never move one
// out of them, never give one Full access or more than the clinic allows, and never touch a General bot, a Chief or a
// person's own bot. Pure: routes/bots-create.ts and routes/bot-patch.ts call it on a clinic server (host/people-host.ts).
import { levelWithin, type ApprovalMode } from "../shared/approval-mode.ts";
import { BOT_PROFILE_SETTINGS } from "./request-auth.ts";
import { sectionKey } from "./store.ts";
import type { TeamRoles } from "./team-roles.ts";
import { userError, type UserError } from "./user-errors.ts";

export const HEAD_APPROVAL_MODES = ["ask", "edits", "auto"] as const;

/** What a head may set on a bot of their departments: everything a profile edit may (BOT_PROFILE_SETTINGS: name, title,
 * description, soul, notifications, look, hidden, modelSelection, requireAvailableModel, fallback, projects, playbooks,
 * assignedSkills), plus the bot's department and approval level. Never its sharing, computer, folder, browser, apps, MCP
 * servers, clinic data grants, command allowlist, Chief flags, or deletion. */
export const HEAD_BOT_FIELDS: ReadonlySet<string> = new Set([...BOT_PROFILE_SETTINGS, "section", "approvalMode", "acknowledgeLocalAuto"]);

export type HeadBotRefusal = UserError & { code: "head_field" | "head_move_out" | "head_approval_full" | "head_approval_policy" | "head_data_move" };

export function headsBot(roles: Pick<TeamRoles, "isManager">, email: string | null | undefined, bot: { section?: string; chiefOfStaff?: boolean; defaultBot?: { person?: string } } | null | undefined): boolean {
  const section = sectionKey(bot?.section);
  return Boolean(email && bot && section !== "" && !bot.chiefOfStaff && !bot.defaultBot?.person && roles.isManager(email, section));
}

/** The first thing in a head's create or PATCH body they may not do; null when there is none. On create, the keys of a
 * nested `settings` count too, and a department is required. `locked`: the bot holds finance or restricted clinic data
 * (its published SQL grant uses a finance or restricted connector), which keeps it in `current`, its department, unless an admin moves it (E-K6). */
export function headBotViolation(body: Record<string, unknown>, ctx: { headed: readonly string[]; sections: readonly string[]; ceiling: ApprovalMode; creating: boolean;
  locked?: boolean; current?: string }): HeadBotRefusal | null {
  const { settings, useDefaults: _useDefaults, ...rest } = body;
  const asked = ctx.creating ? rest : body;
  const nested = ctx.creating && settings && typeof settings === "object" && !Array.isArray(settings) ? settings as Record<string, unknown> : {};
  const keys = [...Object.keys(asked), ...Object.keys(nested), ...(ctx.creating && settings !== undefined && nested !== settings ? ["settings"] : [])];
  const fields = { ...nested, ...asked };
  // A PATCH may name one of the bot's conversations; a new bot takes no ids.
  const field = keys.find((key) => !HEAD_BOT_FIELDS.has(key) && (ctx.creating || key !== "threadId"));
  if (field !== undefined) return { ...userError("serverError.head.field", { field }), code: "head_field" };
  if (!ctx.creating && ctx.locked && "section" in fields && sectionKey(typeof fields.section === "string" ? fields.section : "") !== sectionKey(ctx.current)) {
    return { ...userError("serverError.head.dataMove"), code: "head_data_move" };
  }
  if (ctx.creating || "section" in fields) {
    const section = typeof fields.section === "string" ? fields.section.trim() : "";
    if (!section || !ctx.headed.includes(section) || !ctx.sections.includes(section)) return { ...userError("serverError.head.moveOut"), code: "head_move_out" };
  }
  if (fields.approvalMode !== undefined) {
    const mode = fields.approvalMode;
    if (typeof mode !== "string" || !(HEAD_APPROVAL_MODES as readonly string[]).includes(mode)) return { ...userError("serverError.head.approvalFull"), code: "head_approval_full" };
    if (!levelWithin(mode as ApprovalMode, ctx.ceiling)) return { ...userError("serverError.head.approvalPolicy", { mode: ctx.ceiling }), code: "head_approval_policy" };
  }
  return null;
}
