import { approvalModeFor, type ApprovalMode } from "../../shared/approval-mode.ts";
import { botAvatarUrlFromStoredPath } from "../../shared/bot-avatar.ts";
import type { CommandAllowlistResponse } from "../../shared/command-allowlist.ts";
import type { WireBot } from "../../shared/wire.ts";
import { deleteAttachment, saveImage } from "../attachments.ts";
import { avatarGenerationRequestSchema, avatarGenerationStateMatches, generateAvatarImage, snapshotAvatarGenerationState } from "../avatar-image.ts";
import { parseBotProfilePatch } from "../bot-profile.ts";
import { commandAllowlistCandidate, type CommandAllowlistStore } from "../command-allowlist.ts";
import type { AppConfig } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import type { createApprovalModeSupport } from "../harness-capabilities.ts";
import type { ProviderRegistry } from "../harness/registry.ts";
import type { hostedModelPolicy } from "../hosted-models.ts";
import { profileSnapshot } from "../profile-revision.ts";
import { recordProfileChange } from "../profile-versions.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { ServerErrorBody } from "../../shared/server-text.ts";
import { sectionKey, type BotRecord, type GroupRecord, type Store } from "../store.ts";
import type { ModelSelectionCheck } from "./bots-create.ts";
import { PASS, type RouteHandler } from "./table.ts";
import { pinnedClientThreadGuard } from "./pinned-client-thread.ts";
import { sawThread } from "../thread-presence.ts";
import { refusalBody, userError } from "../user-errors.ts";
import { readThreadNotifications, type NotificationListed } from "./notifications.ts";

export interface BotSettingsRouteDeps {
  store: Store;
  cfg: AppConfig;
  registry: Pick<ProviderRegistry, "get">;
  commandAllowlist: Pick<CommandAllowlistStore, "add" | "remove">;
  commandAllowlistDrivers: ReadonlySet<string>;
  cloudHome: boolean;
  cloudOwnerProfileFields: readonly ("name" | "title" | "description" | "soul" | "notifications")[];
  hostedModels: ReturnType<typeof hostedModelPolicy>;
  supportsApprovalMode: ReturnType<typeof createApprovalModeSupport>;
  directTurnBots: { get(threadId: string): BotRecord | undefined };
  broadcast(payload: Record<string, unknown>): void;
  notificationListed: NotificationListed;
  wireBot(bot: BotRecord): WireBot;
  cloudOwnerSession(auth: RequestAuth): boolean;
  /** On a Team Cloud a member who can edit the bot changes its profile as its owner would. */
  levelOf?(auth: RequestAuth, botId: string): string;
  storedAvatarExists(avatarUrl: string): boolean;
  requestedTaskBot(botId: string, rawThreadId: unknown): BotRecord;
  threadBusy(botId: string, threadId: string): boolean;
  activeGroupTurnForBot(botId: string): { group: GroupRecord; threadId: string } | null;
  checkedModelSelection(raw: unknown, current?: { selection: ModelSelection; busy: boolean }, requireAvailableModel?: boolean): ModelSelectionCheck;
  engineSwitchNeedsAsk(mode: ApprovalMode, from: ModelSelection, to: ModelSelection): boolean;
  readCursor(threadId: string): { lastReadMessageId?: string };
  canManageCommandAllowlist(auth: RequestAuth): boolean;
  commandAllowlistResponse(bot: BotRecord): CommandAllowlistResponse;
  cardAnswerRefusal(auth: RequestAuth, threadId: string, requestId: string, behavior: string): string | null;
  /** A standing grant widens what the bot does without asking (host/people-host.ts approvalRefusal). */
  approvalRefusal?(auth: RequestAuth, botId: string): (ServerErrorBody & { status: number; code: string }) | null;
  /** A person opened this conversation (a Team Cloud's Needs you lines for them there are done). */
  threadRead?(auth: RequestAuth, threadId: string): void;
  /** A Team Cloud: marks a bot's shared conversation read or unread for this person alone (host/room-reads.ts); false
   * for a private chat, which keeps its one mark. */
  personMarkThread?(auth: RequestAuth, threadId: string, unread: boolean): boolean;
  /** A clinic server several people sign in to: a bot's profile is an admin's, or its department head's (head-bots.ts). */
  walled?(): boolean;
  headsBot?(auth: RequestAuth, botId: string): boolean;
}

export type BotModelChangeDeps = Pick<BotSettingsRouteDeps, "store" | "hostedModels" | "supportsApprovalMode" | "requestedTaskBot" | "threadBusy" |
  "activeGroupTurnForBot" | "checkedModelSelection" | "engineSwitchNeedsAsk">;
/** `found` runs once the bot is known, before anything is weighed (the clinic route's pinned-thread guard). */
export type BotModelChange = (botId: string, body: unknown, found?: (bot: BotRecord) => void) =>
  | { ok: true; bot: BotRecord; before: ModelSelection }
  | { ok: false; status: number; body: Record<string, unknown>; code?: "invalid_body" | "not_found" };

/** A bot's engine and model (PATCH /api/bots/:id/model), with every check and refusal it has; Clinicle support's
 * PATCH /api/platform/bots/:id/model makes the same change through it (SPEC-P34 P3 §3.3). */
export function botModelChange(deps: BotModelChangeDeps): BotModelChange {
  const { store, hostedModels, supportsApprovalMode, requestedTaskBot, threadBusy, activeGroupTurnForBot, checkedModelSelection, engineSwitchNeedsAsk } = deps;
  return (botId, body, found) => {
    if (body && typeof body === "object" && !Array.isArray(body)) {
      const unsupported = Object.keys(body).find(
        (key) => key !== "instanceId" && key !== "model" && key !== "effort" && key !== "variant",
      );
      if (unsupported) return { ok: false, status: 400, body: { error: `unsupported model field: ${unsupported}` }, code: "invalid_body" };
    }
    const existing = store.bot(botId);
    if (!existing) return { ok: false, status: 404, body: { error: "no such bot" }, code: "not_found" };
    found?.(existing);
    const selected = requestedTaskBot(existing.id, undefined);
    if (existing.approvalGrant) {
      return { ok: false, status: 409, body: { error: "wait for the approval-level change to finish before changing models" } };
    }
    const checked = checkedModelSelection(
      body,
      { selection: selected.modelSelection, busy: threadBusy(selected.id, selected.threadId) },
      true,
    );
    if (!checked.ok) return { ok: false, status: checked.status, body: { ...refusalBody(checked) } };
    if (activeGroupTurnForBot(existing.id)) {
      const groupChecked = checkedModelSelection(checked.selection, { selection: existing.modelSelection, busy: true });
      if (!groupChecked.ok) return { ok: false, status: groupChecked.status, body: { ...refusalBody(groupChecked) } };
    }
    if ([existing, selected].some((owner) => {
      const mode = approvalModeFor(owner);
      return mode === "custom" &&
        (!supportsApprovalMode(checked.selection, mode) || engineSwitchNeedsAsk(mode, owner.modelSelection, checked.selection));
    })) {
      return { ok: false, status: 400, body: {
        error: "Changing providers with elevated permissions requires choosing Ask first",
      } };
    }
    const before = existing.modelSelection;
    const bot = store.patchBot(existing.id, { modelSelection: checked.selection });
    if (!bot) return { ok: false, status: 404, body: { error: "no such bot" }, code: "not_found" };
    store.patchTask(bot.id, selected.threadId, { modelSelection: undefined,
      ...hostedModels?.resetTask(selected.modelSelection, checked.selection) });
    return { ok: true, bot, before };
  };
}

export function createBotSettingsRoutes(deps: BotSettingsRouteDeps): RouteHandler {
  const {
    store, cfg, registry, commandAllowlist,
    commandAllowlistDrivers: COMMAND_ALLOWLIST_DRIVERS, cloudHome: CLOUD_HOME, cloudOwnerProfileFields: CLOUD_OWNER_PROFILE_FIELDS,
    directTurnBots, broadcast, notificationListed, wireBot, cloudOwnerSession, storedAvatarExists,
    requestedTaskBot, readCursor, canManageCommandAllowlist, commandAllowlistResponse, cardAnswerRefusal,
  } = deps;
  const pinnedClientThread = pinnedClientThreadGuard(store);
  const changeModel = botModelChange(deps);
  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    let m: RegExpMatchArray | null = null;
    const requirePinnedClientThread = pinnedClientThread(auth, req);
    m = path.match(/^\/api\/bots\/([\w-]+)\/avatar\/generate$/);
    if (m && method === "POST") {
      const existing = store.bot(m[1]);
      if (!existing) return json(res, 404, { error: "no such bot" });
      // Snapshot the fields this request owns before the first await, so a late result cannot win.
      const initialAvatar = snapshotAvatarGenerationState(existing);
      const parsed = avatarGenerationRequestSchema.safeParse(await readBody(req));
      if (!parsed.success) {
        return json(res, 400, { error: `prompt must be at most 400 characters` });
      }
      const generated = await generateAvatarImage(cfg, existing, parsed.data.prompt);
      const current = store.bot(existing.id);
      if (!current) return json(res, 404, { error: "no such bot" });
      if (!avatarGenerationStateMatches(initialAvatar, current)) {
        return json(res, 409, { error: "avatar changed while generation was in progress" });
      }
      const saved = saveImage(generated.bytes, generated.mime);
      const avatarUrl = botAvatarUrlFromStoredPath(saved.path);
      if (!avatarUrl) throw Object.assign(new Error("Could not store the generated avatar"), { status: 500 });
      const avatarCrop = initialAvatar.avatarCrop && initialAvatar.avatarCrop !== "mascot"
        ? initialAvatar.avatarCrop
        : "circle";
      const bot = store.patchBot(current.id, { avatarUrl, avatarCrop });
      if (!bot) {
        deleteAttachment(saved.path);
        return json(res, 404, { error: "no such bot" });
      }
      const visible = wireBot(bot);
      broadcast({ kind: "bot", bot: visible });
      return json(res, 201, { avatarUrl, bot: visible });
    }
    m = path.match(/^\/api\/bots\/([\w-]+)\/profile$/);
    if (m && method === "PATCH") {
      const parsed = parseBotProfilePatch(await readBody(req), true);
      if (!parsed.ok) return json(res, 400, { error: parsed.error });
      if (parsed.patch.avatarUrl && !storedAvatarExists(parsed.patch.avatarUrl)) {
        return json(res, 400, { error: "avatarUrl must reference an existing stored image" });
      }
      const existingBot = store.bot(m[1]);
      if (existingBot && deps.walled?.() && auth.kind === "session" && !auth.scopes.includes("admin") && !deps.headsBot?.(auth, existingBot.id)) {
        return json(res, 403, { ...userError("serverError.head.notYourDepartment", { department: sectionKey(existingBot.section) || "General" }), code: "not_your_department" });
      }
      // On a Cloud home these fields ride every owner turn: only the owner's own devices change them.
      if (CLOUD_HOME && existingBot && !cloudOwnerSession(auth) && deps.levelOf?.(auth, existingBot.id) !== "edit") {
        const changed = CLOUD_OWNER_PROFILE_FIELDS.find((field) => parsed.patch[field] !== undefined && (field === "notifications"
          ? (parsed.patch.notifications !== false) !== (existingBot.notifications !== false)
          : parsed.patch[field] !== (existingBot[field] ?? "")));
        if (changed) return json(res, 403, { error: "On this Cloud only its owner can change a bot's name, title, description, instructions or notifications." });
      }
      const beforeProfile = existingBot ? profileSnapshot(existingBot) : undefined;
      const bot = store.patchBotProfile(m[1], parsed.patch);
      if (!bot) return json(res, 404, { error: "no such bot" });
      if (beforeProfile) recordProfileChange(bot.id, "user", "api", beforeProfile, profileSnapshot(bot));
      const visible = wireBot(bot);
      broadcast({ kind: "bot", bot: visible });
      return json(res, 200, { bot: visible });
    }
    m = path.match(/^\/api\/bots\/([\w-]+)\/model$/);
    if (m && method === "PATCH") {
      const changed = changeModel(m[1]!, await readBody(req), (existing) => requirePinnedClientThread(existing.id, undefined));
      return changed.ok ? json(res, 200, { bot: wireBot(changed.bot) }) : json(res, changed.status, changed.body);
    }
    m = path.match(/^\/api\/bots\/([\w-]+)\/read$/);
    if (m && method === "POST") {
      const body = await readBody(req);
      requirePinnedClientThread(m[1], body?.threadId);
      const current = requestedTaskBot(m[1], body?.threadId);
      sawThread(current.threadId);
      deps.threadRead?.(auth, current.threadId);
      if (deps.personMarkThread?.(auth, current.threadId, false)) {
        readThreadNotifications(current.threadId, broadcast, notificationListed(auth));
        return json(res, 200, { bot: wireBot(store.bot(current.id)!) });
      }
      const task = store.taskByThread(current.id, current.threadId), cursor = readCursor(current.threadId);
      const changed = Boolean(task?.unread) || (cursor.lastReadMessageId !== undefined && task?.lastReadMessageId !== cursor.lastReadMessageId);
      if (changed) store.patchTask(current.id, current.threadId, { unread: false, ...cursor });
      readThreadNotifications(current.threadId, broadcast, notificationListed(auth));
      const visible = wireBot(store.bot(current.id)!);
      if (changed) broadcast({ kind: "bot", bot: visible });
      return json(res, 200, { bot: visible });
    }
    m = path.match(/^\/api\/bots\/([\w-]+)\/command-allowlist(?:\/([\w-]+))?$/);
    if (m && ["GET", "POST", "DELETE"].includes(method)) {
      if (!canManageCommandAllowlist(auth)) return json(res, 403, { error: "Only the owner or an admin can manage command permissions." });
      const bot = requestedTaskBot(m[1], url.searchParams.get("threadId") ?? undefined);
      if (method === "GET" && !m[2]) return json(res, 200, commandAllowlistResponse(bot));
      if (method === "POST" && !m[2]) {
        const candidate = commandAllowlistCandidate(await readBody(req));
        if (!candidate) return json(res, 400, { error: "Enter an exact command without secret values, an absolute working folder, and a provider." });
        const instance = registry.get(candidate.providerInstanceId);
        if (!instance || !COMMAND_ALLOWLIST_DRIVERS.has(instance.driverKind)) {
          return json(res, 400, { error: "This provider does not supply structured command approvals." });
        }
        commandAllowlist.add(bot.id, candidate);
        return json(res, 200, commandAllowlistResponse(bot));
      }
      if (method === "DELETE" && m[2]) {
        commandAllowlist.remove(bot.id, m[2]);
        return json(res, 200, commandAllowlistResponse(bot));
      }
      return json(res, 405, { error: "Unsupported command allowlist operation" });
    }
    m = path.match(/^\/api\/bots\/([\w-]+)\/always-allow$/);
    if (m && method === "POST") {
      const body = await readBody(req);
      requirePinnedClientThread(m[1], body?.threadId);
      const allowKey = typeof body.allowKey === "string" ? body.allowKey : "";
      const bot = requestedTaskBot(m[1], body.threadId);
      if (!allowKey) return json(res, 400, { error: "allowKey required" });
      const pending = store.messagesFor(bot.threadId).find((message) =>
        message.card?.requestId &&
        !message.card.answered &&
        message.card.dismissed !== true &&
        message.card.allowKey === allowKey
      );
      if (!pending) {
        return json(res, 409, { error: "that grant is not on a pending approval for this bot" });
      }
      // A standing grant is an approval: only those who may approve the card may remember it.
      const refusal = cardAnswerRefusal(auth, bot.threadId, pending.card!.requestId!, "allow");
      if (refusal) return json(res, 403, { error: refusal });
      const widening = deps.approvalRefusal?.(auth, bot.id);
      if (widening) { const { status, ...body } = widening; return json(res, status, body); }
      const savedBot = store.bot(bot.id)!;
      store.patchBot(bot.id, {
        alwaysAllow: [...new Set([...(savedBot.alwaysAllow ?? []), allowKey])].slice(0, 200),
      });
      store.patchTask(bot.id, bot.threadId, {
        alwaysAllow: [...new Set([...(bot.alwaysAllow ?? []), allowKey])].slice(0, 200),
      });
      const live = directTurnBots.get(bot.threadId);
      if (live) live.alwaysAllow = [...new Set([...(live.alwaysAllow ?? []), allowKey])].slice(0, 200);
      const updated = store.bot(bot.id)!;
      const visible = wireBot(updated);
      broadcast({ kind: "bot", bot: visible });
      return json(res, 200, { bot: visible });
    }
    return PASS;
  };
}
