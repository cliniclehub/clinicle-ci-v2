// Who may explain and who may decide what the organization's data means. Asking a question needs neither right. The
// lists are an administrator's to set and are read live, so a person removed from one loses the right at once.
import { z } from "zod";

import type { AccessTeam } from "../../../shared/agent-platform.ts";
import type { SemanticRoles } from "../../../shared/semantic.ts";
import type { Audit } from "../audit.ts";
import type { PlatformDb } from "../db.ts";
import { audienceIncludes, PlatformError, principalLabel, type Principal } from "../principal.ts";
import { audienceSchema } from "../schemas.ts";

const EMPTY: SemanticRoles = { stewards: { everyone: false, teams: [], people: [] }, approvers: { everyone: false, teams: [], people: [] }, fourEyes: false };
const rolesInput = z.object({ stewards: audienceSchema, approvers: audienceSchema, fourEyes: z.boolean().default(false) }).strict();

export type SemanticRight = "answer" | "approve" | "manage";
export type SemanticRoleStore = ReturnType<typeof createSemanticRoles>;

export function createSemanticRoles(deps: { platform: PlatformDb; audit: Audit; teams: () => readonly AccessTeam[]; now?: () => number }) {
  const { platform, audit } = deps;
  const now = deps.now ?? Date.now;
  const get = (): SemanticRoles => {
    const row = platform.get<{ value_json: string }>("SELECT value_json FROM platform_settings WHERE workspace_id = ? AND key = 'semantic_roles'", platform.workspaceId);
    return row ? { ...EMPTY, ...(JSON.parse(row.value_json) as Partial<SemanticRoles>) } : EMPTY;
  };
  const listed = (audience: SemanticRoles["approvers"]) => audience.everyone || audience.teams.length > 0 || audience.people.length > 0;

  /** The right a person holds, or null. An administrator always explains; an administrator decides only while no
   * approver is named, so naming data owners takes the decision away from everyone else. */
  function roleFor(principal: Principal, right: SemanticRight): "admin" | "steward" | "approver" | null {
    if (principal.workspaceId !== platform.workspaceId || principal.kind === "system") return null;
    const roles = get();
    if (right === "manage") return principal.admin ? "admin" : null;
    if (right === "approve") {
      if (listed(roles.approvers)) return audienceIncludes(roles.approvers, principal, deps.teams()) ? "approver" : null;
      return principal.admin ? "admin" : null;
    }
    if (principal.admin) return "admin";
    if (audienceIncludes(roles.stewards, principal, deps.teams())) return "steward";
    return audienceIncludes(roles.approvers, principal, deps.teams()) ? "approver" : null;
  }

  return {
    get,
    roleFor,
    can: (principal: Principal, right: SemanticRight) => roleFor(principal, right) !== null,
    /** The role used, or a refusal that is written to the audit log. */
    require(principal: Principal, right: SemanticRight, target: { kind: string; id: string }): "admin" | "steward" | "approver" {
      const role = roleFor(principal, right);
      if (role) return role;
      audit.record({ actor: principal, action: `semantic.${right}`, targetKind: target.kind, targetId: target.id, outcome: "denied", detail: { reason: "not authorized" } });
      throw new PlatformError(403, right === "approve" ? "Only a data owner named as an approver can approve or reject what the organization's data means."
        : right === "answer" ? "Only an onboarding specialist or a data owner can explain what the organization's data means."
        : "Only a workspace administrator can change who explains and who approves.");
    },
    save(input: unknown, actor: Principal): SemanticRoles {
      if (!actor.admin || actor.workspaceId !== platform.workspaceId) {
        audit.record({ actor, action: "semantic.roles", targetKind: "settings", targetId: "semantic_roles", outcome: "denied" });
        throw new PlatformError(403, "Only a workspace administrator can change who explains and who approves.");
      }
      const parsed = rolesInput.safeParse(input);
      if (!parsed.success) throw new PlatformError(400, "Check the lists of onboarding specialists and approvers.", parsed.error.issues.slice(0, 10).map(({ path, message }) => ({ path: path.join("."), message })));
      platform.run(`INSERT INTO platform_settings (workspace_id, key, value_json, updated_by, updated_at) VALUES (?, 'semantic_roles', ?, ?, ?)
        ON CONFLICT(workspace_id, key) DO UPDATE SET value_json = excluded.value_json, updated_by = excluded.updated_by, updated_at = excluded.updated_at WHERE platform_settings.workspace_id = :ws`,
      platform.workspaceId, JSON.stringify(parsed.data), principalLabel(actor), now());
      audit.record({ actor, action: "semantic.roles", targetKind: "settings", targetId: "semantic_roles", outcome: "allowed", detail: {
        stewards: parsed.data.stewards.people.length + parsed.data.stewards.teams.length, approvers: parsed.data.approvers.people.length + parsed.data.approvers.teams.length, fourEyes: parsed.data.fourEyes,
      } });
      return parsed.data;
    },
  };
}
