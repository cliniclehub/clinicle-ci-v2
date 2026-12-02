// Frozen at roles/phase0-base (8fa95ecf74185d8f4d3d0dab853ab200dd98a31e): the capability checks the handlers make today,
// as pure functions of facts. approvalCap and configRefusal's owner-only test are host/people-host.ts's, with the facts
// people-host reads passed in; headsBot is head-bots.ts's behind people-host's wrapper; HEAD_APPROVAL_MODES and
// HEAD_BOT_FIELDS are head-bots.ts's; the body narrowing is request-auth.ts's, copied unchanged, with bot-profile.ts's
// BOT_PROFILE_PATCH_FIELDS written out. The oracle of the equivalence proof (SPEC §D-3.3): it never changes after the
// step-0 commit.
import { levelWithin, type ApprovalMode } from "../../../shared/approval-mode.ts";
import type { ClinicPolicy } from "../../../shared/clinic.ts";
import type { ConfigChange, ConfigNow, RequestRole } from "../../host/people-host.ts";

/** What people-host's approvalCap reads: whether the server is a shared clinic, roleOf, and headsBot for the bot. */
export interface ApprovalFacts { clinicShared: boolean; role: RequestRole; headsBot: boolean }

/** What headsBot reads of a bot: its department ('' or blank is General), and whether it is a Chief or a person's own. */
export interface BotFacts { section?: string; chiefOfStaff?: boolean; defaultBot?: { person?: string } }

/** head-bots.ts headsBot behind people-host's wrapper: the session's email manages the bot's department, which is not
 * General, and the bot is no Chief and nobody's own. `heads`: the departments the email manages (team-roles isManager). */
export function headsBot(person: { email?: string | null; heads: readonly string[] }, bot: BotFacts | null | undefined): boolean {
  const section = bot?.section?.trim() || "";
  return Boolean(person.email && bot && section !== "" && !bot.chiefOfStaff && !bot.defaultBot?.person && person.heads.includes(section));
}

/** The highest level this caller may give the bot or one of its conversations, null when they may not widen at all. */
export function approvalCap(facts: ApprovalFacts, ceiling: ApprovalMode): ApprovalMode | null {
  if (!facts.clinicShared) return ceiling;
  const role = facts.role;
  if (role === "owner" || role === "admin" || role === "local") return ceiling;
  if (role === "staff" && facts.headsBot) return levelWithin("auto", ceiling) ? "auto" : ceiling;
  return null;
}

const same = (left: string, right: string) => left.trim().toLowerCase() === right.trim().toLowerCase();

/** configRefusal's test: the config PATCH changes what only someone acting as the owner may (refused owner_only). */
export function configOwnerOnly(patch: ConfigChange, current: ConfigNow): boolean {
  const added = (next: string[] | undefined, before: string[] | undefined) =>
    (next ?? []).some((entry) => !(before ?? []).some((kept) => same(kept, entry)));
  const changes = <T>(next: T | undefined, before: T | undefined) => next !== undefined && (next ?? undefined) !== before;
  return (patch.clinic !== undefined && Object.entries(patch.clinic).some(([key, value]) => changes(value, current.clinic?.[key as keyof ClinicPolicy]))) ||
    changes(patch.decisions?.retentionDays, current.decisions?.retentionDays) ||
    changes(patch.threads?.eventLogRetentionDays, current.threads?.eventLogRetentionDays) ||
    changes(patch.threads?.eventLogMaxBytes, current.threads?.eventLogMaxBytes) ||
    (patch.signIn?.admins !== undefined && (added(patch.signIn.admins, current.signIn?.admins) || added(current.signIn?.admins, patch.signIn.admins)));
}

export const HEAD_APPROVAL_MODES = ["ask", "edits", "auto"] as const;

const BOT_PROFILE_PATCH_FIELDS = [
  "name", "title", "description", "soul", "notifications", "avatarUrl", "avatarCrop", "avatarZoom", "avatarFocusX", "avatarFocusY",
  "mascotBody", "mascotFaceColor", "voice", "speakReplies", "replyStyle",
] as const;

/** A client may change how a bot looks, never what it may do. */
const CLIENT_BOT_PATCH_FIELDS = new Set([
  "unread", "pinned", "pinnedMessageId", "color", "mascotExpression", "mascotBody", "mascotFaceColor",
  "avatarUrl", "avatarCrop", "avatarZoom", "avatarFocusX", "avatarFocusY", "sidebarHidden", "welcomed",
]);
/** How a bot looks to everyone who sees it. */
const SHARED_LOOK_FIELDS = new Set([
  "color", "mascotExpression", "mascotBody", "mascotFaceColor", "avatarUrl", "avatarCrop", "avatarZoom", "avatarFocusX", "avatarFocusY",
]);
/** `ownMausBot`: the session's own MausBot on a Team Cloud, which its member may also rename. `teamMember`: a Team Cloud
 * member's session, which changes no other bot's look. */
export function clientBotPatchViolation(body: unknown, ownMausBot = false, teamMember = false): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "body";
  for (const key of Object.keys(body)) {
    if (ownMausBot && key === "name") continue;
    if (!CLIENT_BOT_PATCH_FIELDS.has(key) || (teamMember && !ownMausBot && SHARED_LOOK_FIELDS.has(key))) return key;
  }
  return null;
}

/** All a paired device or a Team Cloud move-in may give a bot it makes or brings in: who the bot is, how it looks, its
 * own playbooks, projects and library skills, and which of this place's models it runs on. Everything else (what it may
 * do and reach, where it runs, its department, whom it answers to or directs, whether it is the MausBot or a package's
 * bot) only an admin on the host sets. */
export const BOT_PROFILE_SETTINGS: ReadonlySet<string> = new Set([
  ...CLIENT_BOT_PATCH_FIELDS, ...BOT_PROFILE_PATCH_FIELDS, "hidden",
  "modelSelection", "requireAvailableModel", "fallback", "projects", "playbooks", "assignedSkills",
]);

/** The first field of `fields` beyond a bot's profile; null when there is none. */
export function adminOnlyBotSetting(fields: Record<string, unknown>): string | null {
  return Object.keys(fields).find((key) => !BOT_PROFILE_SETTINGS.has(key)) ?? null;
}

export function botProfileSettings(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([key]) => BOT_PROFILE_SETTINGS.has(key)));
}

/** What a Team Cloud member who can edit a bot may change: its profile and model (as a bot they bring in), and which of
 * the team's connected apps and MCP servers it uses. Never what it may do on its computer, where it runs, its department
 * or whom it answers to or directs: those stay an admin's. `knowledgeSources` is left out on purpose: granting an agent
 * the clinic's shared documents is an admin's (not in BOT_PROFILE_SETTINGS either). */
const EDITOR_BOT_PATCH_FIELDS: ReadonlySet<string> = new Set([
  ...BOT_PROFILE_SETTINGS, "threadId", "composio", "connectorTools", "connectorScopes", "mcpServers",
]);
/** A member who can only view a bot marks it read, nothing else. */
const VIEWER_BOT_PATCH_FIELDS: ReadonlySet<string> = new Set(["unread"]);

export function memberBotPatchViolation(body: unknown, level: "view" | "chat" | "edit", ownMausBot = false, teamMember = false): string | null {
  if (level === "chat") return clientBotPatchViolation(body, ownMausBot, teamMember);
  if (!body || typeof body !== "object" || Array.isArray(body)) return "body";
  const allowed = level === "edit" ? EDITOR_BOT_PATCH_FIELDS : VIEWER_BOT_PATCH_FIELDS;
  return Object.keys(body).find((key) => !allowed.has(key)) ?? null;
}

/** What a Team Cloud member may say of a bot they make: what someone who can edit a bot may change, and nothing else.
 * Its sharing, its department, whom it answers to, what it may do and where it runs are not theirs to set at creation:
 * the bot starts private to them with the server's own defaults. The first field beyond that; null when there is none. */
export function memberBotCreateViolation(body: Record<string, unknown>): string | null {
  const { settings, useDefaults: _useDefaults, ...asked } = body;
  const nested = settings && typeof settings === "object" && !Array.isArray(settings) ? Object.keys(settings) : settings === undefined ? [] : ["settings"];
  return [...Object.keys(asked), ...nested].find((key) => key === "threadId" || !EDITOR_BOT_PATCH_FIELDS.has(key)) ?? null;
}

/** Same for a room: name and reading state, never its folder or who answers. */
const CLIENT_GROUP_PATCH_FIELDS = new Set(["name", "bulletin", "unread", "pinnedMessageId", "section", "turnTimeoutMinutes"]);
export function clientGroupPatchViolation(body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "body";
  for (const key of Object.keys(body)) if (!CLIENT_GROUP_PATCH_FIELDS.has(key)) return key;
  return null;
}


export const HEAD_BOT_FIELDS: ReadonlySet<string> = new Set([...BOT_PROFILE_SETTINGS, "section", "approvalMode", "acknowledgeLocalAuto"]);
