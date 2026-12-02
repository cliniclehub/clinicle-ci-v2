import { createHash } from "node:crypto";

import type { Audience, BotCapabilityConfig, ConfigStatus, ConfigVersion, PublicationState, ValidationIssue } from "../../shared/agent-platform.ts";
import { shadowed } from "../shadow-hook.ts";
import type { Audit } from "./audit.ts";
import type { PlatformDb } from "./db.ts";
import { heldIn, showing, whenHeld } from "./grants-shadow.ts";
import { PlatformError, principalLabel, type Principal } from "./principal.ts";
import { audienceSchema, capabilityConfigSchema } from "./schemas.ts";

export const ACCESS_CHANGE_NOTE = "Access Map";

const isAccessIssue = ({ path }: ValidationIssue) => path === "access" || path.startsWith("access.");

interface VersionRow {
  bot_id: string; version: number; status: ConfigStatus; config_json: string; config_hash: string; validation_json: string | null;
  validated_at: number | null; note: string; created_by: string; created_at: number; published_by: string | null; published_at: number | null;
}

export interface Publication {
  botId: string;
  version: number;
  state: PublicationState;
  config: BotCapabilityConfig;
}

export type Validator = (botId: string, config: BotCapabilityConfig) => ValidationIssue[];

export const canonical = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) =>
  item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
    : item);

/** The port hashes the configuration's canonical text: it must not hold a held secret. */
const configHeld = whenHeld((input) => heldIn(canonical(input.config)));

export const configHash = (config: BotCapabilityConfig): string => {
  const hash = createHash("sha256").update(canonical(config)).digest("hex");
  return showing() ? shadowed("grants", { kind: "configHash", config }, hash, configHeld) : hash;
};

function view(row: VersionRow): ConfigVersion {
  return {
    botId: row.bot_id, version: row.version, status: row.status, config: capabilityConfigSchema.parse(JSON.parse(row.config_json)),
    configHash: row.config_hash, issues: row.validation_json ? JSON.parse(row.validation_json) as ValidationIssue[] : null,
    validatedAt: row.validated_at, createdBy: row.created_by, createdAt: row.created_at, publishedBy: row.published_by,
    publishedAt: row.published_at, note: row.note,
  };
}

export type Registry = ReturnType<typeof createRegistry>;

export function createRegistry(deps: { platform: PlatformDb; audit: Audit; validate: Validator;
  publicationIssues?: (config: BotCapabilityConfig, actor: Principal) => ValidationIssue[]; now?: () => number }) {
  const { platform, audit } = deps;
  const now = deps.now ?? Date.now;
  const ws = platform.workspaceId;

  const row = (botId: string, version: number) =>
    platform.get<VersionRow>("SELECT * FROM bot_config_versions WHERE workspace_id = ? AND bot_id = ? AND version = ?", ws, botId, version);
  const draftRow = (botId: string) =>
    platform.get<VersionRow>("SELECT * FROM bot_config_versions WHERE workspace_id = ? AND bot_id = ? AND status = 'draft' ORDER BY version DESC LIMIT 1", ws, botId);
  const nextVersion = (botId: string) =>
    (platform.get<{ v: number | null }>("SELECT MAX(version) AS v FROM bot_config_versions WHERE workspace_id = :ws AND bot_id = ?", botId)?.v ?? 0) + 1;
  const publicationRow = (botId: string) =>
    platform.get<{ bot_id: string; version: number; state: PublicationState }>("SELECT bot_id, version, state FROM bot_publications WHERE workspace_id = ? AND bot_id = ?", ws, botId);

  function parseConfig(input: unknown): BotCapabilityConfig {
    const parsed = capabilityConfigSchema.safeParse(input);
    if (!parsed.success) {
      throw new PlatformError(400, "The configuration does not match the capability contract.", parsed.error.issues.slice(0, 20).map(({ path, message }) => ({
        level: "error", path: path.join("."), message,
      })));
    }
    return parsed.data;
  }

  function issuesFor(botId: string, config: BotCapabilityConfig) {
    return deps.validate(botId, config);
  }

  function assertUnchangedSince(botId: string, baseVersion: number | null | undefined) {
    if (baseVersion !== undefined && (publicationRow(botId)?.version ?? null) !== baseVersion) {
      throw new PlatformError(409, "This bot changed since you opened it. Reload it to see the current version.");
    }
  }

  function publishWithAccess(botId: string, from: number, config: BotCapabilityConfig, actor: Principal, rebaseDraft: (draft: Audience) => Audience,
    issues: ValidationIssue[], detail: Record<string, unknown> = {}): ConfigVersion {
    const hash = configHash(config);
    const draft = draftRow(botId);
    const version = draft?.version ?? nextVersion(botId);
    const draftVersion = draft ? nextVersion(botId) : null;
    const at = now();
    platform.transaction(() => {
      if (draft) {
        const before = view(draft).config;
        const rebased: BotCapabilityConfig = { ...before, access: rebaseDraft(before.access) };
        platform.run("UPDATE bot_config_versions SET version = ?, config_json = ?, config_hash = ?, validation_json = NULL, validated_at = NULL WHERE workspace_id = :ws AND bot_id = ? AND version = ? AND status = 'draft'",
          draftVersion, JSON.stringify(rebased), configHash(rebased), botId, draft.version);
      }
      platform.run("UPDATE bot_config_versions SET status = 'superseded' WHERE workspace_id = ? AND bot_id = ? AND status = 'published'", ws, botId);
      platform.run(`INSERT INTO bot_config_versions (workspace_id, bot_id, version, status, config_json, config_hash, validation_json, validated_at, note, created_by, created_at, published_by, published_at)
        VALUES (?, ?, ?, 'published', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ws, botId, version, JSON.stringify(config), hash, JSON.stringify(issues), at, ACCESS_CHANGE_NOTE, principalLabel(actor), at, principalLabel(actor), at);
      platform.run("UPDATE bot_publications SET version = ?, updated_by = ?, updated_at = ? WHERE workspace_id = :ws AND bot_id = ?", version, principalLabel(actor), at, botId);
    });
    const { access } = config;
    audit.record({ actor, action: "bot.access.publish", targetKind: "bot", targetId: botId, outcome: "allowed", detail: {
      version, from, hash, everyone: access.everyone, teams: access.teams.length, people: access.people.length, draft: draftVersion, ...detail,
    } });
    return view(row(botId, version)!);
  }

  function publish(botId: string, actor: Principal, version: VersionRow, action: string): ConfigVersion {
    const config = capabilityConfigSchema.parse(JSON.parse(version.config_json));
    const issues = [...issuesFor(botId, config), ...(deps.publicationIssues?.(config, actor) ?? [])];
    const at = now();
    if (issues.some(({ level }) => level === "error")) {
      platform.run("UPDATE bot_config_versions SET validation_json = ?, validated_at = ? WHERE workspace_id = :ws AND bot_id = ? AND version = ?", JSON.stringify(issues), at, botId, version.version);
      audit.record({ actor, action, targetKind: "bot", targetId: botId, outcome: "denied", detail: { version: version.version, errors: issues.filter(({ level }) => level === "error").length } });
      throw new PlatformError(422, "Fix the configuration errors before publishing.", issues);
    }
    platform.transaction(() => {
      platform.run("UPDATE bot_config_versions SET status = 'superseded' WHERE workspace_id = ? AND bot_id = ? AND status = 'published'", ws, botId);
      platform.run("UPDATE bot_config_versions SET status = 'published', validation_json = ?, validated_at = ?, published_by = ?, published_at = ? WHERE workspace_id = :ws AND bot_id = ? AND version = ?",
        JSON.stringify(issues), at, principalLabel(actor), at, botId, version.version);
      platform.run(`INSERT INTO bot_publications (bot_id, workspace_id, version, state, updated_by, updated_at) VALUES (?, ?, ?, 'active', ?, ?)
        ON CONFLICT(bot_id) DO UPDATE SET version = excluded.version, state = 'active', updated_by = excluded.updated_by, updated_at = excluded.updated_at
        WHERE bot_publications.workspace_id = :ws`,
      botId, ws, version.version, principalLabel(actor), at);
    });
    audit.record({ actor, action, targetKind: "bot", targetId: botId, outcome: "allowed", detail: { version: version.version, hash: version.config_hash, warnings: issues.length } });
    return view(row(botId, version.version)!);
  }

  return {
    parseConfig,
    draft: (botId: string) => { const found = draftRow(botId); return found ? view(found) : null; },
    version: (botId: string, version: number) => { const found = row(botId, version); return found ? view(found) : null; },
    versions(botId: string): ConfigVersion[] {
      return platform.all<VersionRow>("SELECT * FROM bot_config_versions WHERE workspace_id = ? AND bot_id = ? ORDER BY version DESC", ws, botId).map(view);
    },
    /** The configuration a new turn or run uses: null for a legacy bot, a disabled one or an archived one. */
    published(botId: string): Publication | null {
      const publication = publicationRow(botId);
      if (!publication || publication.state !== "active") return null;
      const found = row(botId, publication.version);
      return found ? { botId, version: found.version, state: publication.state, config: view(found).config } : null;
    },
    publication(botId: string) {
      const publication = publicationRow(botId);
      return publication ? { version: publication.version, state: publication.state } : null;
    },
    /** A version pinned by a running turn or workflow: it must have been published once. */
    pinned(botId: string, version: number): BotCapabilityConfig | null {
      const found = row(botId, version);
      return found && (found.status === "published" || found.status === "superseded") ? view(found).config : null;
    },
    configuredBots(): string[] {
      return platform.all<{ bot_id: string }>("SELECT DISTINCT bot_id FROM bot_config_versions WHERE workspace_id = ?", ws).map(({ bot_id }) => bot_id);
    },
    saveDraft(botId: string, input: unknown, actor: Principal, note = "", baseVersion?: number | null): ConfigVersion {
      const config = parseConfig(input);
      assertUnchangedSince(botId, baseVersion);
      const hash = configHash(config);
      const at = now();
      const existing = draftRow(botId);
      if (existing) {
        platform.run("UPDATE bot_config_versions SET config_json = ?, config_hash = ?, validation_json = NULL, validated_at = NULL, note = ?, created_by = ?, created_at = ? WHERE workspace_id = :ws AND bot_id = ? AND version = ?",
          JSON.stringify(config), hash, note.slice(0, 500), principalLabel(actor), at, botId, existing.version);
      } else {
        platform.run(`INSERT INTO bot_config_versions (workspace_id, bot_id, version, status, config_json, config_hash, note, created_by, created_at)
          VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, ?)`, ws, botId, nextVersion(botId), JSON.stringify(config), hash, note.slice(0, 500), principalLabel(actor), at);
      }
      const saved = draftRow(botId)!;
      audit.record({ actor, action: "bot.draft.save", targetKind: "bot", targetId: botId, outcome: "allowed", detail: { version: saved.version, hash } });
      return view(saved);
    },
    discardDraft(botId: string, actor: Principal): boolean {
      const existing = draftRow(botId);
      if (!existing) return false;
      platform.run("DELETE FROM bot_config_versions WHERE workspace_id = :ws AND bot_id = ? AND version = ? AND status = 'draft'", botId, existing.version);
      audit.record({ actor, action: "bot.draft.discard", targetKind: "bot", targetId: botId, outcome: "allowed", detail: { version: existing.version } });
      return true;
    },
    validate(botId: string, actor: Principal): ConfigVersion {
      const existing = draftRow(botId);
      if (!existing) throw new PlatformError(404, "This bot has no draft to validate.");
      const config = view(existing).config;
      const issues = [...issuesFor(botId, config), ...(deps.publicationIssues?.(config, actor) ?? [])];
      platform.run("UPDATE bot_config_versions SET validation_json = ?, validated_at = ? WHERE workspace_id = :ws AND bot_id = ? AND version = ?", JSON.stringify(issues), now(), botId, existing.version);
      audit.record({ actor, action: "bot.validate", targetKind: "bot", targetId: botId, outcome: issues.some(({ level }) => level === "error") ? "denied" : "allowed",
        detail: { version: existing.version, errors: issues.filter(({ level }) => level === "error").length, warnings: issues.filter(({ level }) => level === "warning").length } });
      return view(draftRow(botId)!);
    },
    issuesFor,
    publish(botId: string, actor: Principal, baseVersion?: number | null): ConfigVersion {
      assertUnchangedSince(botId, baseVersion);
      const existing = draftRow(botId);
      if (!existing) throw new PlatformError(404, "Save a draft before publishing.");
      return publish(botId, actor, existing, "bot.publish");
    },
    /** Publishes an earlier version's configuration again as a new version; history stays linear. */
    rollback(botId: string, version: number, actor: Principal): ConfigVersion {
      const target = row(botId, version);
      if (!target || (target.status !== "published" && target.status !== "superseded")) throw new PlatformError(404, "Only a version that was published can be restored.");
      if (draftRow(botId)) throw new PlatformError(409, "Publish or discard the current draft before restoring an earlier version.");
      const next = nextVersion(botId);
      platform.run(`INSERT INTO bot_config_versions (workspace_id, bot_id, version, status, config_json, config_hash, note, created_by, created_at)
        VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, ?)`, ws, botId, next, target.config_json, target.config_hash, `Restored from version ${version}`, principalLabel(actor), now());
      try {
        return publish(botId, actor, row(botId, next)!, "bot.rollback");
      } catch (error) {
        platform.run("DELETE FROM bot_config_versions WHERE workspace_id = :ws AND bot_id = ? AND version = ? AND status = 'draft'", botId, next);
        throw error;
      }
    },
    publishAccess(botId: string, input: Audience, actor: Principal, expectedVersion?: number): ConfigVersion {
      const parsed = audienceSchema.safeParse(input);
      if (!parsed.success) {
        throw new PlatformError(400, "List who may use the bot as everyone, existing teams or email addresses.", parsed.error.issues.slice(0, 20).map(({ path, message }) => ({
          level: "error", path: ["access", ...path].join("."), message,
        })));
      }
      const access = parsed.data;
      const publication = publicationRow(botId);
      if (!publication || publication.state !== "active") throw new PlatformError(404, "This bot has no active published configuration. Publish it in the Bot Builder first.");
      if (expectedVersion !== undefined && expectedVersion !== publication.version) throw new PlatformError(409, "This bot was published again since you loaded it.");
      const current = row(botId, publication.version)!;
      const config: BotCapabilityConfig = { ...view(current).config, access };
      const hash = configHash(config);
      if (hash === current.config_hash) return view(current);
      const issues = issuesFor(botId, config).filter(isAccessIssue);
      if (issues.some(({ level }) => level === "error")) {
        audit.record({ actor, action: "bot.access.publish", targetKind: "bot", targetId: botId, outcome: "denied", detail: { from: publication.version, errors: issues.filter(({ level }) => level === "error").length } });
        throw new PlatformError(422, "Fix who may use this bot before publishing.", issues);
      }
      return publishWithAccess(botId, publication.version, config, actor, () => access, issues);
    },
    /** Removing a team only narrows who may use a bot, so nothing else is validated. */
    dropTeam(teamId: string, actor: Principal): Array<{ botId: string; version: number }> {
      const without = (access: Audience): Audience => ({ ...access, teams: access.teams.filter((id) => id !== teamId) });
      return platform.transaction(() => {
        const published: Array<{ botId: string; version: number }> = [];
        for (const { bot_id: botId } of platform.all<{ bot_id: string }>("SELECT DISTINCT bot_id FROM bot_config_versions WHERE workspace_id = ? ORDER BY bot_id", ws)) {
          const publication = publicationRow(botId);
          const current = publication ? view(row(botId, publication.version)!).config : null;
          if (publication && current?.access.teams.includes(teamId)) {
            const config: BotCapabilityConfig = { ...current, access: without(current.access) };
            const issues = issuesFor(botId, config).filter(isAccessIssue);
            published.push({ botId, version: publishWithAccess(botId, publication.version, config, actor, without, issues, { removedTeam: teamId }).version });
            continue;
          }
          const draft = draftRow(botId);
          const drafted = draft ? view(draft).config : null;
          if (!draft || !drafted?.access.teams.includes(teamId)) continue;
          const rebased: BotCapabilityConfig = { ...drafted, access: without(drafted.access) };
          const hash = configHash(rebased);
          platform.run("UPDATE bot_config_versions SET config_json = ?, config_hash = ?, validation_json = NULL, validated_at = NULL WHERE workspace_id = :ws AND bot_id = ? AND version = ? AND status = 'draft'",
            JSON.stringify(rebased), hash, botId, draft.version);
          audit.record({ actor, action: "bot.draft.save", targetKind: "bot", targetId: botId, outcome: "allowed", detail: { version: draft.version, hash, removedTeam: teamId } });
        }
        return published;
      });
    },
    setState(botId: string, state: PublicationState, actor: Principal) {
      const publication = publicationRow(botId);
      if (!publication) throw new PlatformError(404, "This bot has never been published.");
      if (state === "active" && publication.state !== "active") {
        const issues = deps.publicationIssues?.(view(row(botId, publication.version)!).config, actor) ?? [];
        if (issues.length) {
          audit.record({ actor, action: "bot.enable", targetKind: "bot", targetId: botId, outcome: "denied", detail: { version: publication.version } });
          throw new PlatformError(422, "This bot has capabilities that require the platform owner to enable it.", issues);
        }
      }
      platform.transaction(() => {
        platform.run("UPDATE bot_publications SET state = ?, updated_by = ?, updated_at = ? WHERE workspace_id = :ws AND bot_id = ?", state, principalLabel(actor), now(), botId);
        if (state === "archived") platform.run("DELETE FROM bot_config_versions WHERE workspace_id = :ws AND bot_id = ? AND status = 'draft'", botId);
      });
      audit.record({ actor, action: `bot.${state === "active" ? "enable" : state === "disabled" ? "disable" : "archive"}`, targetKind: "bot", targetId: botId, outcome: "allowed", detail: { version: publication.version } });
    },
    /** A deleted bot: its publication ends and its drafts go; published versions stay for the audit trail. */
    forgetBot(botId: string, actor: Principal | string) {
      const publication = publicationRow(botId);
      platform.transaction(() => {
        platform.run("DELETE FROM bot_config_versions WHERE workspace_id = :ws AND bot_id = ? AND status = 'draft'", botId);
        if (publication) platform.run("UPDATE bot_publications SET state = 'archived', updated_at = ? WHERE workspace_id = :ws AND bot_id = ?", now(), botId);
      });
      if (publication) audit.record({ actor, action: "bot.archive", targetKind: "bot", targetId: botId, outcome: "allowed", detail: { reason: "bot deleted" } });
    },
  };
}
