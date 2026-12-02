// Frozen at roles/phase0-base (8fa95ecf74185d8f4d3d0dab853ab200dd98a31e): a whole copy of server/people-rules.ts, its imports
// moved here; the oracle of the equivalence proof (SPEC §D-3.3). It never changes after the step-0 commit.
// Who may do what to whom among a clinic's people (spec A§3.7), as pure functions of the one asking and the person asked
// about. Each answers null (allowed) or the refusal to send. The command line (a shell on the server) may do everything;
// the machine's own owner on an unshared server acts as the owner; while no owner is set, an admin acts as the owner for
// everything but assigning one.
import type { PersonRole, PersonStatus } from "../../people-store.ts";
import { userError, type UserErrorKey } from "../../user-errors.ts";

export type Actor =
  | { kind: "cli" }
  | { kind: "local" }
  | { kind: "platform" }
  | { kind: "owner"; id: string }
  /** `id`: null for a session with no people row (a paired device, a sign-in list address). */
  | { kind: "admin"; id: string | null; ownerless: boolean }
  | { kind: "head"; id: string | null; heads: string[] }
  /** Also a service caller (a bot's shell on a shared server), with no id. */
  | { kind: "staff"; id: string | null };

export type RefusalCode =
  | "admin_only" | "owner_only" | "not_your_department" | "invalid_role" | "owner_protected" | "self" | "last_admin" | "not_admin"
  | "platform_only" | "owner_or_admin_only" | "people_store" | "approval_widen" | "approval_ceiling" | "default_above_ceiling";

export type Refusal = ReturnType<typeof userError> & { status: 400 | 403 | 409; code: RefusalCode };

type Target = { id: string; role: PersonRole; status: PersonStatus };

const KEYS: Record<RefusalCode, UserErrorKey> = {
  admin_only: "serverError.people.adminOnly",
  owner_only: "serverError.people.ownerOnly",
  not_your_department: "serverError.head.notYourDepartment",
  invalid_role: "serverError.people.invalidRole",
  owner_protected: "serverError.people.ownerProtected",
  self: "serverError.people.self",
  last_admin: "serverError.people.lastAdmin",
  not_admin: "serverError.people.notAdmin",
  platform_only: "serverError.platform.only",
  owner_or_admin_only: "serverError.platform.ownerOrAdminOnly",
  people_store: "serverError.people.useAccounts",
  approval_widen: "serverError.approval.widen",
  approval_ceiling: "serverError.approval.ceiling",
  default_above_ceiling: "serverError.clinic.defaultAboveCeiling",
};

export const refuse = (status: Refusal["status"], code: RefusalCode, params?: { department: string } | { mode: string }): Refusal => ({ status, code, ...userError(KEYS[code], params) });

/** The owner, or someone acting as the owner. */
const actsAsOwner = (actor: Actor) => actor.kind === "cli" || actor.kind === "local" || actor.kind === "owner" || (actor.kind === "admin" && actor.ownerless);
const isAdminLike = (actor: Actor) => actsAsOwner(actor) || actor.kind === "admin";
const idOf = (actor: Actor) => ("id" in actor ? actor.id : null);

export function createRefusal(actor: Actor, role: PersonRole, departments: readonly string[]): Refusal | null {
  if (role !== "admin" && role !== "staff") return refuse(400, "invalid_role");
  if (actor.kind === "head") {
    if (role !== "staff") return refuse(403, "owner_only");
    const outside = departments.find((department) => !actor.heads.includes(department));
    if (departments.length === 0 || outside !== undefined) return refuse(403, "not_your_department", { department: outside ?? actor.heads[0] ?? "" });
    return null;
  }
  if (!isAdminLike(actor)) return refuse(403, "admin_only");
  return role === "admin" && !actsAsOwner(actor) ? refuse(403, "owner_only") : null;
}

export function changeRefusal(
  actor: Actor,
  target: Target,
  change: { name?: string; role?: PersonRole; status?: PersonStatus },
  context: { ownerSet: boolean; activeAdmins: number },
): Refusal | null {
  if (actor.kind === "cli") return null;
  if (!isAdminLike(actor) || target.role === "platform") return refuse(403, "admin_only");
  const roleChange = change.role !== undefined && change.role !== target.role;
  const statusChange = change.status !== undefined && change.status !== target.status;
  const owner = actsAsOwner(actor);
  if (target.role === "owner") {
    if (roleChange || statusChange) return refuse(409, "owner_protected");
    return owner ? null : refuse(403, "owner_only");
  }
  const self = idOf(actor) === target.id;
  if (self && (roleChange || statusChange)) return refuse(409, "self");
  if (!owner && (roleChange || (target.role === "admin" && !self))) return refuse(403, "owner_only");
  const losesAdmin = target.role === "admin" && target.status === "active" && ((roleChange && change.role === "staff") || (statusChange && change.status === "disabled"));
  if (!context.ownerSet && losesAdmin && context.activeAdmins <= 1) return refuse(409, "last_admin");
  return null;
}

export function resetRefusal(actor: Actor, target: Target): Refusal | null {
  if (actor.kind === "cli") return null;
  if (target.role === "platform") return refuse(403, "admin_only");
  if (actor.kind === "platform") return target.role === "owner" || target.role === "admin" ? null : refuse(403, "owner_or_admin_only");
  if (!isAdminLike(actor)) return refuse(403, "admin_only");
  if (idOf(actor) === target.id) return refuse(409, "self");
  if (target.role === "owner") return refuse(409, "owner_protected");
  return target.role === "admin" && !actsAsOwner(actor) ? refuse(403, "owner_only") : null;
}

/** The owner hands over; the machine's owner or the command line too, once an owner exists. */
export function transferRefusal(actor: Actor, target: Target, context: { ownerSet: boolean }): Refusal | null {
  const allowed = actor.kind === "owner" || ((actor.kind === "local" || actor.kind === "cli") && context.ownerSet);
  if (!allowed) return refuse(403, "owner_only");
  return activeAdmin(target) ? null : refuse(409, "not_admin");
}

/** Clinicle support assigns a new owner from the clinic's active admins (K12); it never creates one. */
export function assignRefusal(actor: Actor, target: Target): Refusal | null {
  if (actor.kind !== "platform" && actor.kind !== "cli") return refuse(403, "platform_only");
  return activeAdmin(target) ? null : refuse(409, "not_admin");
}

const activeAdmin = (target: Target) => target.role === "admin" && target.status === "active";
