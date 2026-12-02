import { z } from "zod";

import { GROUP_MANAGERS_PATH, MANAGED_GROUPS_PATH, type ManagedGroupsView } from "../../shared/group-managers.ts";
import type { AgentPlatform } from "../agent-platform/platform.ts";
import { PlatformError, type Principal } from "../agent-platform/principal.ts";
import { teamMemberEmail } from "../agent-platform/schemas.ts";
import { allows, ownerOrAdmin, type RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface GroupManagerRouteDeps {
  platform: Pick<AgentPlatform, "teams" | "workspaceId">;
  principalOf(auth: RequestAuth): Principal;
  /** Active, verified workspace identities, from the authoritative roster or live verified sign-ins. */
  verifiedPeople(): ReadonlyArray<{ email: string; role: "owner" | "admin" | "member" }>;
  sessionLive(id: string): boolean;
  /** Group managers are not used here (a clinic server, where department heads manage their people): every route refuses,
   * and a person's own list is empty. */
  off?(): boolean;
}

const managersPath = new RegExp(`^${GROUP_MANAGERS_PATH}/([\\w-]{1,128})$`, "u");
const membersPath = new RegExp(`^${MANAGED_GROUPS_PATH}/([\\w-]{1,128})/members$`, "u");
const assignmentInput = z.object({ email: teamMemberEmail, manager: z.boolean() }).strict();
const membershipInput = z.object({ email: teamMemberEmail, member: z.boolean() }).strict();

export function createGroupManagerRoutes(deps: GroupManagerRouteDeps): RouteHandler {
  const { teams, workspaceId } = deps.platform;

  return async ({ req, res, path, method, auth, json, readBody }) => {
    const adminGroup = managersPath.exec(path)?.[1];
    const managedGroup = membersPath.exec(path)?.[1];
    const listManaged = path === MANAGED_GROUPS_PATH;
    if (!adminGroup && !managedGroup && !listManaged) return PASS;

    res.setHeader("Cache-Control", "private, no-store");
    if (deps.off?.()) {
      if (listManaged && method === "GET") return json(res, 200, { rosters: [] } satisfies ManagedGroupsView);
      return json(res, 403, { error: "Group managers are not used on this server: department heads manage their department's people." });
    }
    if (adminGroup && !allows(auth, "access-map.view", undefined, () => ownerOrAdmin(auth))) return json(res, 403, { error: "Only a workspace administrator can manage group managers." });
    const allow = adminGroup ? ["GET", "PUT"] : managedGroup ? ["PUT"] : ["GET"];
    if (!allow.includes(method)) {
      res.setHeader("Allow", allow.join(", "));
      return json(res, 405, { error: "Method not allowed." });
    }
    if (auth.kind === "loopback" && auth.trust === "service") return json(res, 403, { error: "A workspace identity is required." });
    if (auth.kind === "session" && auth.session.moveIn) return json(res, 403, { error: "A workspace identity is required." });

    try {
      const input = method === "PUT" ? await readBody(req) : undefined;
      if (auth.kind === "session" && !deps.sessionLive(auth.session.id)) return json(res, 401, { error: "This session has ended." });
      const actor = deps.principalOf(auth);
      if (actor.workspaceId !== workspaceId) return json(res, 403, { error: "A workspace identity is required." });
      const directory = deps.verifiedPeople();
      const people = new Set(directory.map(({ email }) => email));
      if (adminGroup) {
        if (auth.kind === "session" && auth.session.teamRole && !directory.some(({ email, role }) => email === actor.email && role !== "member")) {
          return json(res, 403, { error: "Only a workspace administrator can manage group managers." });
        }
        if (method === "GET") return json(res, 200, teams.managerAssignments(adminGroup, actor, people));
        const { email, manager } = assignmentInput.parse(input);
        return json(res, 200, teams.setManager(adminGroup, email, manager, actor, people));
      }

      const signedInEmail = auth.kind === "session" && !auth.session.token ? auth.session.email?.trim().toLowerCase() : undefined;
      if (!signedInEmail || signedInEmail !== actor.email) {
        if (listManaged) return json(res, 200, { rosters: [] } satisfies ManagedGroupsView);
        return json(res, 404, { error: "No such managed group." });
      }
      if (listManaged) return json(res, 200, { rosters: teams.managedGroups(actor, people) } satisfies ManagedGroupsView);
      const { email, member } = membershipInput.parse(input);
      return json(res, 200, teams.setManagedMember(managedGroup!, email, member, actor, people));
    } catch (error) {
      if (error instanceof PlatformError) return json(res, error.status, { error: error.message });
      if (error instanceof z.ZodError) return json(res, 400, { error: "Send a valid email address and a boolean for the requested change." });
      if (error && typeof error === "object" && "status" in error && typeof error.status === "number") {
        return json(res, error.status, { error: error instanceof Error ? error.message : "Request failed." });
      }
      console.error(JSON.stringify({ event: "group_manager_route_error", path, method, error: error instanceof Error ? error.message.slice(0, 200) : "unknown" }));
      return json(res, 500, { error: "The group could not complete this request." });
    }
  };
}
