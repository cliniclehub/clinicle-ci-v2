// Heads' department additions (docs/features/roles-and-access/SPEC.md §B-3.10, G4, decision 9): an addition by someone
// without departments.approve on the department becomes a pending request in people.db, and takes effect when someone who
// holds it approves. Removals are not requests. Approving writes team-roles.json first, then closes the request; a failed
// close is retried by the next approve, which re-adds nobody (team-roles.ts change). Listing closes, as withdrawn by
// `system`, any pending request whose person is disabled or gone or whose department no longer exists (no job).
// The routes record the activity rows (requestRow); this module writes nothing else. A colleague the approval was handed
// to also lists and decides (SPEC-P6 D1, D5), never their own addition: approves() reads own permissions only.
import type { DepartmentRequest as WireDepartmentRequest } from "../../shared/access.ts";
import type { WireTeamRoles } from "../../shared/team-roles.ts";
import type { AdminActionRow } from "../admin-activity.ts";
import type { PeopleStore } from "../people-store.ts";
import type { Allows, RequestAuth } from "../request-auth.ts";
import type { TeamRoles } from "../team-roles.ts";
import type { UserErrorKey } from "../user-errors.ts";
import type { DelegationUse } from "./access-host.ts";
import type { DelegableKey } from "./delegations.ts";
import { PermissionStoreError, type DepartmentRequest } from "./store.ts";

export interface RequestRefusal { status: number; key: UserErrorKey; code: string; params?: Record<string, string> }
type Answer<T> = T | { refused: RequestRefusal };

export interface DepartmentRequests {
  /** This session's additions to the department apply at once: departments.approve on it, or today's rule for every
   * credential that is not a clinic person session. */
  approves(auth: RequestAuth, department: string): boolean;
  /** The session's pending request to add this account to the department, opened unless one is already waiting. */
  open(auth: RequestAuth, department: string, email: string): Answer<{ request: WireDepartmentRequest; created: boolean }>;
  /** A13: everything pending that the session may decide, and their own. */
  list(auth: RequestAuth): Answer<{ requests: WireDepartmentRequest[] }>;
  /** A14: the department's people after the addition, as they were before it, and the closed request. */
  approve(auth: RequestAuth, id: string): Answer<{ request: WireDepartmentRequest; team: WireTeamRoles; before: WireTeamRoles; via: DelegationUse | null }>;
  /** A15. */
  deny(auth: RequestAuth, id: string): Answer<{ request: WireDepartmentRequest; via: DelegationUse | null }>;
  /** A16: the head who asked only. */
  withdraw(auth: RequestAuth, id: string): Answer<{ request: WireDepartmentRequest }>;
  /** A department rename (host/team-roles-host.ts): its pending requests are renamed in the same listener. */
  renamed(from: string, to: string): void;
  /** A department deleted: its pending requests are withdrawn, so a new department under the name inherits none. */
  removed(department: string): void;
}

const refused = (status: number, key: UserErrorKey, code: string, params?: Record<string, string>) =>
  ({ refused: { status, key, code, ...(params ? { params } : {}) } });
const FORBIDDEN = refused(403, "serverError.access.forbidden", "access_forbidden");
const NOT_FOUND = refused(404, "serverError.access.requestNotFound", "request_not_found");
const CLOSED = refused(409, "serverError.access.requestClosed", "request_closed");

/** The admin activity row of a request's step (§B-3.12); decided under a hand-over, both people (SPEC-P6 D §3.8). */
export function requestRow(step: "create" | "approve" | "deny" | "withdraw", request: WireDepartmentRequest, via?: DelegationUse | null): Omit<AdminActionRow, "at" | "actor"> {
  return { category: "people", action: `department.request.${step}`, target: { kind: "department", id: request.department, name: request.department },
    after: { person: request.person.email, request: request.id,
      ...(via ? { delegation: { id: via.id, from: { email: via.from.email, name: via.from.name }, to: { email: via.to.email, name: via.to.name } } } : {}) } };
}

export function createDepartmentRequests(deps: {
  people: Pick<PeopleStore, "get" | "byEmail" | "permissions">;
  personIdOf(auth: RequestAuth): string | null;
  allows: Allows;
  /** access-host.ts delegatedTo. */
  delegated(auth: RequestAuth, key: DelegableKey, item: { kind: "department"; id: string }): DelegationUse | null;
  /** The named departments now (never General). */
  departments(): string[];
  /** team-roles.json's people; a department only it has counts too. */
  roles(): Pick<TeamRoles, "change" | "list">;
}): DepartmentRequests {
  const { people } = deps;
  const store = people.permissions;
  const departments = () => [...new Set([...deps.departments(), ...deps.roles().list().map(({ department }) => department).filter(Boolean)])];
  const approves = (auth: RequestAuth, department: string) => deps.allows(auth, "departments.approve", { kind: "department", id: department }, () => true);
  const wire = (request: DepartmentRequest): WireDepartmentRequest => {
    const person = people.get(request.personId), by = people.get(request.requestedBy);
    return {
      id: request.id, department: request.department,
      person: { id: request.personId, name: person?.name || person?.email || "", email: person?.email ?? "", status: person?.status ?? "disabled" },
      requestedBy: { id: request.requestedBy, name: by?.name || by?.email || "" }, at: request.requestedAt, status: request.status,
    };
  };
  /** A clinic person session, and the request it names, still pending. */
  const pending = (auth: RequestAuth, id: string): Answer<{ me: string; request: DepartmentRequest }> => {
    const me = deps.personIdOf(auth);
    if (!me) return FORBIDDEN;
    const request = store.request(id);
    if (!request) return NOT_FOUND;
    return { me, request };
  };
  /** May answer the department's requests: by their own departments.approve on it, else through a hand-over. */
  const decider = (auth: RequestAuth, department: string): { via: DelegationUse | null } | null => {
    const item = { kind: "department" as const, id: department };
    if (deps.allows(auth, "departments.approve", item, () => false)) return { via: null };
    const via = deps.delegated(auth, "departments.approve", item);
    return via ? { via } : null;
  };
  const gone = (request: DepartmentRequest) => {
    const person = people.get(request.personId);
    return !person || person.status !== "active" || !departments().includes(request.department);
  };

  return {
    approves,
    open(auth, department, email) {
      const me = deps.personIdOf(auth), person = people.byEmail(email);
      // An address the sign-in lists know has no account to ask for yet: an admin adds it (as routes/people.ts POST).
      if (me && !person) return refused(403, "serverError.people.adminOnly", "admin_only");
      if (!me || !person || person.role === "platform") return refused(400, "serverError.department.unknownPerson", "unknown_person", { email });
      try {
        const { request, created } = store.openRequest({ department, personId: person.id, by: me });
        return { request: wire(request), created };
      } catch (error) {
        if (error instanceof PermissionStoreError && error.code === "limit_reached") return refused(409, "serverError.access.limit", "limit_reached", { max: String(error.max) });
        throw error;
      }
    },
    list(auth) {
      const me = deps.personIdOf(auth);
      if (!me) return FORBIDDEN;
      const named = departments();
      const asks = named.some((department) => deps.allows(auth, "departments.edit", { kind: "department", id: department }, () => false));
      // Holding departments.approve at `all` lists, with no departments yet too (an admin, A13): an empty list, not a 403.
      const decidesAll = deps.allows(auth, "departments.approve", undefined, () => false);
      if (!asks && !decidesAll && !named.some((department) => decider(auth, department))) return FORBIDDEN;
      const open = store.requests({ status: "pending" }).filter((request) => {
        if (!gone(request)) return true;
        store.closeRequest(request.id, "withdrawn", "system");
        return false;
      });
      return { requests: open.flatMap((request) => {
        if (request.requestedBy === me) return [wire(request)];
        const via = decider(auth, request.department)?.via;
        if (via === undefined) return [];
        return [{ ...wire(request), ...(via ? { via: { id: via.from.id, name: via.from.name || via.from.email } } : {}) }];
      }) };
    },
    approve(auth, id) {
      const found = pending(auth, id);
      if ("refused" in found) return found;
      const { me, request } = found;
      const decided = decider(auth, request.department);
      if (!decided) return FORBIDDEN;
      if (request.requestedBy === me) return refused(403, "serverError.access.requestOwn", "request_own");
      // D5c (§R-D5): under a hand-over, someone else approves adding the delegate.
      if (decided.via && request.personId === me) return refused(403, "serverError.access.delegationSelfRequest", "delegation_self_request");
      if (request.status !== "pending") return CLOSED;
      if (!departments().includes(request.department)) {
        store.closeRequest(id, "withdrawn", "system");
        return CLOSED;
      }
      const person = people.get(request.personId);
      if (!person || person.status !== "active") return refused(409, "serverError.access.personInactive", "person_inactive");
      const { before, after } = deps.roles().change(request.department, { add: { members: [person.email] } });
      const closed = store.closeRequest(id, "approved", me);
      return { request: wire(closed), team: { department: request.department, ...after }, before: { department: request.department, ...before }, via: decided.via };
    },
    deny(auth, id) {
      const found = pending(auth, id);
      if ("refused" in found) return found;
      const decided = decider(auth, found.request.department);
      if (!decided) return FORBIDDEN;
      if (found.request.status !== "pending") return CLOSED;
      return { request: wire(store.closeRequest(id, "denied", found.me)), via: decided.via };
    },
    withdraw(auth, id) {
      const found = pending(auth, id);
      if ("refused" in found) return found;
      if (found.request.requestedBy !== found.me) return FORBIDDEN;
      if (found.request.status !== "pending") return CLOSED;
      return { request: wire(store.closeRequest(id, "withdrawn", found.me)) };
    },
    renamed: (from, to) => store.renameRequests(from, to),
    removed: (department) => store.withdrawRequests(department),
  };
}
