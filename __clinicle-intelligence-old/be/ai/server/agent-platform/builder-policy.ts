import { z } from "zod";

import {
  BUILDER_CAPABILITY_MODES, CAPABILITY_TYPES, builderCapabilityMode,
  type BotCapabilityConfig, type BuilderPolicy, type BuilderPolicyView, type ValidationIssue,
} from "../../shared/agent-platform.ts";
import type { Audit } from "./audit.ts";
import type { PlatformDb } from "./db.ts";
import { PlatformError, principalLabel, type Principal } from "./principal.ts";

const policyInput = z.object({
  revision: z.number().int().nonnegative(),
  modes: z.partialRecord(z.enum(CAPABILITY_TYPES.map(({ key }) => key)), z.enum(BUILDER_CAPABILITY_MODES)),
  sqlAgentTemplate: z.boolean().optional(),
}).strict();
const publishingInput = policyInput.pick({ revision: true, modes: true });
const templatesInput = z.object({ revision: policyInput.shape.revision, sqlAgentTemplate: z.boolean() }).strict();

export function createBuilderPolicy(db: PlatformDb, audit: Audit, now = Date.now) {
  const workspace = db.workspaceId;
  function read(): BuilderPolicy {
    const row = db.get<{ value_json: string }>(
      "SELECT value_json FROM platform_settings WHERE workspace_id = ? AND key = 'builder_policy'", workspace,
    );
    return row ? policyInput.parse(JSON.parse(row.value_json)) : { revision: 0, modes: {} };
  }

  function view(actor: Principal): BuilderPolicyView {
    const eligible = actor.workspaceId === workspace && actor.admin;
    const canManage = eligible && actor.platformOwner === true;
    return { ...read(), canManage, canManageTemplates: canManage || (eligible && actor.organizationOwner === true) };
  }

  function save(actor: Principal, update: Pick<BuilderPolicy, "revision"> & Partial<BuilderPolicy>, action: string): BuilderPolicyView {
    return db.transaction(() => {
      const before = read();
      if (update.revision !== before.revision) throw new PlatformError(409, "Bot Builder policy changed. Reload it before saving.");
      const policy = { ...before, ...update, revision: before.revision + 1 };
      db.run(`INSERT INTO platform_settings (workspace_id, key, value_json, updated_by, updated_at) VALUES (?, 'builder_policy', ?, ?, ?)
        ON CONFLICT(workspace_id, key) DO UPDATE SET value_json = excluded.value_json, updated_by = excluded.updated_by, updated_at = excluded.updated_at WHERE platform_settings.workspace_id = :ws`,
      workspace, JSON.stringify(policy), principalLabel(actor), now());
      audit.record({ actor, action, targetKind: "settings", targetId: "builder_policy", outcome: "allowed", detail: policy });
      return view(actor);
    });
  }

  return {
    view,
    save(actor: Principal, value: unknown): BuilderPolicyView {
      if (actor.workspaceId !== workspace || !actor.admin || actor.platformOwner !== true) {
        audit.record({ actor, action: "builder.policy", targetKind: "settings", targetId: "builder_policy", outcome: "denied" });
        throw new PlatformError(403, "Only the platform owner can change Bot Builder policy.");
      }
      return save(actor, publishingInput.parse(value), "builder.policy");
    },
    saveTemplates(actor: Principal, value: unknown): BuilderPolicyView {
      if (!view(actor).canManageTemplates) {
        audit.record({ actor, action: "builder.templates", targetKind: "settings", targetId: "builder_policy", outcome: "denied" });
        throw new PlatformError(403, "Only an organization or platform owner can change Bot Builder templates.");
      }
      return save(actor, templatesInput.parse(value), "builder.templates");
    },
    issues(config: BotCapabilityConfig, actor: Principal): ValidationIssue[] {
      const policy = view(actor);
      return CAPABILITY_TYPES.flatMap(({ key, title }): ValidationIssue[] =>
        config.capabilities[key].enabled && builderCapabilityMode(policy, key) !== "publish"
          ? [{ level: "error", path: `capabilities.${key}`, message: `${title} requires the platform owner to publish it.` }]
          : []);
    },
  };
}
