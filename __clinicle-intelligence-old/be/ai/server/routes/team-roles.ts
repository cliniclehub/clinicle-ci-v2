// A department's people (docs/agent-app/teams.md). GET /api/teams/people lists every department's members, managers and
// access level for an admin, and only the departments they manage for a manager. PATCH /api/teams/<segment>/people
// {add?, remove?} adds and takes out people (TeamPeopleChange): an admin members and managers, a manager the members of
// their own department only, never one of its managers. PUT {access} is an admin's; on a Team Cloud PUT also still takes
// whole member and manager lists, while a clinic server refuses them, so two edits at once can't undo each other.
// <segment> is the department's name through encodeURIComponent, and GENERAL_SEGMENT ("@general") for General.
// Security: all three are client-scoped (request-auth.ts CLIENT_ALLOW) so a manager's session reaches them; the checks here
// are the gate. Every address must be someone this place knows; nobody new comes in from outside it. On a clinic a member
// added by someone without departments.approve on the department waits for approval (G4, decision 9): the PATCH answers
// 202 with the request, and the department's people stay as they were; removals apply at once.
import { z } from "zod";

import { ownerEmail } from "../../shared/bot-owner.ts";
import {
  MAX_TEAM_MANAGERS, MAX_TEAM_MEMBERS, TEAM_ROLES_PATH, departmentOfSegment, type TeamRolesEntry, type TeamRolesListing,
  type TeamPeopleChange, type TeamRolesPerson, type WireTeamRoles,
} from "../../shared/team-roles.ts";
import type { AdminActionRow } from "../admin-activity.ts";
import { requestRow, type DepartmentRequests } from "../permissions/requests.ts";
import { allows, ownerOrAdmin, type RequestAuth } from "../request-auth.ts";
import { teamAccessSchema, teamEmailSchema, type TeamRoles } from "../team-roles.ts";
import { userError, type UserErrorKey } from "../user-errors.ts";
import { PASS, type RouteContext, type RouteHandler } from "./table.ts";

const ONE_TEAM = /^\/api\/teams\/([^/]{1,400})\/people$/;

const updateBody = z.object({
  members: z.array(teamEmailSchema).max(MAX_TEAM_MEMBERS).optional(),
  managers: z.array(teamEmailSchema).max(MAX_TEAM_MANAGERS).optional(),
  access: teamAccessSchema.optional(),
}).strict();

const changeSide = z.object({
  members: z.array(teamEmailSchema).max(MAX_TEAM_MEMBERS).optional(),
  managers: z.array(teamEmailSchema).max(MAX_TEAM_MEMBERS).optional(),
}).strict();
const changeBody = z.object({ add: changeSide.optional(), remove: changeSide.optional() }).strict() satisfies z.ZodType<TeamPeopleChange>;

/** The people this place knows: the pickers offer them, and every address a department names must be one of them. */
export interface TeamPeopleDirectory {
  people(): TeamRolesPerson[];
  knows(email: string): boolean;
}

export interface TeamRoleRouteDeps {
  roles: TeamRoles;
  /** Every named department there is now. General is not a team. */
  departments(): string[];
  /** Null where nobody but the owner signs in (one person's own computer or Cloud): a department has no people there. */
  directory(): TeamPeopleDirectory | null;
  /** The address a session speaks for; null for none (loopback, a paired device without an email). */
  personOf(auth: RequestAuth): string | null;
  /** Settings → Activity: a manager's request is client-scoped, so the admin audit never sees it. */
  record?(auth: RequestAuth, row: Omit<AdminActionRow, "at" | "actor">): void;
  /** Off a Team Cloud: activity rows name who was added and removed (by person, A§3.10), where a Team Cloud's keep counts,
   * and PUT takes the access level only (people change by PATCH). */
  byAddress?: boolean;
  /** G4: whose additions wait for approval, and the requests they open. Absent: every addition applies at once. */
  requests?: Pick<DepartmentRequests, "approves" | "open">;
}

const NO_PEOPLE = "Departments have people only where several people sign in: a Team Cloud, or a server with a list of people.";
const label = (department: string) => department || "General";

export function createTeamRoleRoutes(deps: TeamRoleRouteDeps): RouteHandler {
  const wire = (department: string): WireTeamRoles => ({ department, ...deps.roles.get(department) });

  const failed = ({ json, res }: RouteContext, status: number, key: UserErrorKey, code: string, params?: Record<string, string>) =>
    json(res, status, { ...userError(key, params), code });
  /** One activity row per change that changed something. */
  const recordChange = (auth: RequestAuth, department: string, before: TeamRolesEntry, after: TeamRolesEntry) => {
    const changed = (["members", "managers", "access"] as const).filter((field) => JSON.stringify(before[field]) !== JSON.stringify(after[field]));
    // On a Team Cloud counts, never the addresses: the log shows that a department's people changed and who changed them.
    // On a clinic server the addresses added and removed, so a department's people are accountable by person.
    if (!changed.length) return;
    const target = { kind: "department", id: department, name: label(department) };
    const summary = (entry: TeamRolesEntry) => ({ members: entry.members.length, managers: entry.managers.length, access: entry.access });
    const moved = (from: TeamRolesEntry, to: TeamRolesEntry) => Object.fromEntries((["members", "managers"] as const)
      .map((field) => [field, to[field].filter((email) => !from[field].includes(email))] as const).filter(([, emails]) => emails.length));
    const access = before.access !== after.access;
    deps.record?.(auth, deps.byAddress
      ? { category: "people", action: "team.update", target, changed, ...(access ? { before: { access: before.access } } : {}),
        after: { added: moved(before, after), removed: moved(after, before), ...(access ? { access: after.access } : {}) } }
      : { category: "people", action: "team.update", target, changed, before: summary(before), after: summary(after) });
  };

  return async (ctx) => {
    const { req, res, path, method, auth, json, readBody } = ctx;
    const listing = path === TEAM_ROLES_PATH;
    const one = listing ? null : ONE_TEAM.exec(path);
    if (!listing && !one) return PASS;
    if (listing ? method !== "GET" : method !== "PUT" && method !== "PATCH") return json(res, 405, { error: listing ? "GET only" : "PUT or PATCH only" });
    const directory = deps.directory();
    if (!directory) return json(res, 404, { error: NO_PEOPLE });
    const admin = allows(auth, "departments.edit", undefined, () => ownerOrAdmin(auth));
    const me = deps.personOf(auth);

    if (listing) {
      const departments = deps.departments();
      const shown = admin ? departments : me ? departments.filter((department) => deps.roles.isManager(me, department)) : [];
      if (!admin && shown.length === 0) return json(res, 403, { error: "Only an admin or a department's manager sees its people." });
      const answer: TeamRolesListing = { admin, teams: shown.map(wire), people: directory.people() };
      return json(res, 200, answer);
    }

    const department = departmentOfSegment(one![1]!);
    const patch = method === "PATCH";
    if (department === null || !deps.departments().includes(department)) {
      return patch ? failed(ctx, 404, "serverError.department.notFound", "no_department") : json(res, 404, { error: "No such department." });
    }
    const notTheirs = () => patch ? failed(ctx, 403, "serverError.head.notYourDepartment", "not_your_department", { department: label(department) })
      : json(res, 403, { error: `Only an admin or a manager of ${label(department)} changes its people.` });
    const mayChange = () => admin || (me !== null && deps.roles.isManager(me, department));
    if (!mayChange()) return notTheirs();
    let raw: unknown;
    try { raw = await readBody(req, 128_000); } catch {
      return patch ? failed(ctx, 400, "serverError.department.badChange", "bad_change") : json(res, 400, { error: "Send the department's people as JSON." });
    }
    // Asked again once the body is here: an admin may have stopped this person heading the department while it came.
    if (!mayChange()) return notTheirs();

    if (patch) {
      const parsedChange = changeBody.safeParse(raw);
      const op = parsedChange.success ? parsedChange.data : null;
      const both = op && (["members", "managers"] as const).some((field) => op.add?.[field]?.some((email) => op.remove?.[field]?.includes(email)));
      if (!op || both) return failed(ctx, 400, "serverError.department.badChange", "bad_change");
      if (!admin && (op.add?.managers !== undefined || op.remove?.managers !== undefined)) return failed(ctx, 403, "serverError.department.headsAdminOnly", "heads_admin_only");
      if (!admin && op.remove?.members?.some((email) => deps.roles.isManager(email, department))) {
        return failed(ctx, 403, "serverError.department.headRemove", "head_remove", { department: label(department) });
      }
      const unknownPerson = [...op.add?.members ?? [], ...op.add?.managers ?? []].find((email) => !directory.knows(email));
      if (unknownPerson) return failed(ctx, 400, "serverError.department.unknownPerson", "unknown_person", { email: unknownPerson });
      const present = deps.roles.get(department).members;
      const waiting = deps.requests && !deps.requests.approves(auth, department) ? (op.add?.members ?? []).filter((email) => !present.includes(email)) : [];
      const opened = [];
      for (const email of waiting) {
        const asked = deps.requests!.open(auth, department, email);
        if ("refused" in asked) return failed(ctx, asked.refused.status, asked.refused.key, asked.refused.code, asked.refused.params);
        opened.push(asked);
      }
      let change: { before: TeamRolesEntry; after: TeamRolesEntry };
      try {
        change = deps.roles.change(department, waiting.length ? { ...op, add: { ...op.add, members: op.add?.members?.filter((email) => !waiting.includes(email)) } } : op);
      } catch (error) {
        if (error instanceof RangeError) return json(res, 400, { error: error.message });
        throw error;
      }
      recordChange(auth, department, change.before, change.after);
      for (const { request, created } of opened) if (created) deps.record?.(auth, requestRow("create", request));
      if (opened.length) {
        return json(res, 202, opened.length === 1 ? { request: opened[0]!.request, code: "approval_needed" } : { requests: opened.map(({ request }) => request), code: "approval_needed" });
      }
      return json(res, 200, { team: { department, ...change.after } satisfies WireTeamRoles });
    }

    const parsed = updateBody.safeParse(raw);
    if (!parsed.success) return json(res, 400, { error: `Send members and managers as email addresses (at most ${MAX_TEAM_MEMBERS} people and ${MAX_TEAM_MANAGERS} managers) and access as view, chat or edit.` });
    const asked = parsed.data;
    // Off a Team Cloud whole lists would undo whatever someone else changed since the app last read them: PATCH instead.
    if (deps.byAddress && (asked.members !== undefined || asked.managers !== undefined)) return failed(ctx, 400, "serverError.department.useChanges", "use_changes");
    if (!admin && (asked.managers !== undefined || asked.access !== undefined)) {
      return json(res, 403, { error: "A manager changes who is in the department; only an admin changes its managers and access." });
    }
    const unknown = [...asked.members ?? [], ...asked.managers ?? []].find((email) => !directory.knows(email));
    if (unknown) return json(res, 400, { error: `${unknown} isn't someone who signs in here. Add people from the list.` });

    const before = deps.roles.get(department);
    const next: TeamRolesEntry = { members: asked.members ?? before.members, managers: asked.managers ?? before.managers, access: asked.access ?? before.access };
    // A manager's list may leave out a manager; the department keeps every manager among its people all the same.
    let after: TeamRolesEntry;
    try {
      after = deps.roles.set(department, next);
    } catch (error) {
      if (error instanceof RangeError) return json(res, 400, { error: error.message });
      throw error;
    }
    recordChange(auth, department, before, after);
    return json(res, 200, { team: { department, ...after } satisfies WireTeamRoles });
  };
}

/** The address a session speaks for: a Team Cloud member's (signed by the Admin) or, off a team, a signed-in person's. */
export function sessionPerson(auth: RequestAuth, teamCloud: boolean): string | null {
  if (auth.kind !== "session" || !auth.session.email || auth.session.moveIn) return null;
  if (teamCloud && auth.session.membershipAuthority !== "team") return null;
  return ownerEmail(auth.session.email);
}
