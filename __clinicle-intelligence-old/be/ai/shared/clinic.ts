// A clinic's people on the wire (self-hosted clinic server): GET /api/people for the Settings → People screen, and the
// fields GET /api/auth/session adds about who is signed in. Head of department is not a role: it is a staff member (or
// admin) whom a department's `managers` names.
import type { ApprovalMode } from "./approval-mode.ts";

export const PEOPLE_PATH = "/api/people";

/** A clinic person's stored role; the platform admin (Clinicle support) is never one of the clinic's people. */
export type ClinicRole = "owner" | "admin" | "staff";

export interface WirePerson {
  id: string;
  email: string;
  name: string;
  role: ClinicRole;
  status: "active" | "disabled";
  /** Departments this person is in, the ones they head included, sorted. */
  departments: string[];
  /** Departments this person heads, sorted. */
  heads: string[];
  lastSignInAt: number | null;
  createdAt: number;
  /** Still on a temporary password. */
  mustChangePassword: boolean;
  demo?: true;
}

export interface PeopleListing {
  people: WirePerson[];
  ownerId: string | null;
  /** The signed-in person's own id; null for a caller with no account. */
  you: string | null;
}

export interface SessionPerson {
  id: string;
  email: string;
  name: string;
  role: ClinicRole;
  heads: string[];
  departments: string[];
}

export interface SessionClinic {
  shared: boolean;
  approvalDefault: ApprovalMode;
  approvalCeiling: ApprovalMode;
  /** Sent only to the owner, admins and the platform admin. */
  ownerSet?: boolean;
}

/** The levels a clinic's policy may name: never Custom, whose rules one person writes on one desktop. */
export const CLINIC_APPROVAL_LEVELS = ["ask", "edits", "auto", "full"] as const;

export type ClinicApprovalLevel = (typeof CLINIC_APPROVAL_LEVELS)[number];

/** config.json `clinic`, the owner's alone: the level new conversations start at, and the highest any may run at. Unset,
 * Ask and Auto on a shared clinic server, Full and Full on a one-person one. */
export interface ClinicPolicy {
  approvalDefault?: ClinicApprovalLevel;
  approvalCeiling?: ClinicApprovalLevel;
  /** The permission store's limits (server/permissions/store.ts ACCESS_LIMITS when unset), read at each write, and whether
   * an API connection added later is checked by role from its first day (SPEC-P34 S34-2: true when unset). */
  access?: { rolesMax?: number; grantsPerSubjectMax?: number; pendingRequestsMax?: number; apiToolsMax?: number; checkNewApiTools?: boolean; heldAreas?: string[] };
  /** How long the support log is kept (server/support-log.ts: 30 to 3650 days, 365 when unset). */
  supportLogRetentionDays?: number;
}

/** Someone's account changed: each window reads GET /api/people and its own session again. */
export interface PeopleFrame {
  kind: "people";
}
