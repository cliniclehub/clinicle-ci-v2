// Roles and access (docs/features/roles-and-access/SPEC.md §C-3.11): the wire between the server and the app.
import type { WirePerson } from "./clinic.ts";

export type AccessAction = "view" | "create" | "edit" | "delete" | "export" | "print" | "approve" | "use";
export type AccessScope = "all" | "in" | "headed" | "own";
export type AccessItemKind = "bot" | "knowledge-space" | "mapping-set" | "api-tool";

/** GET /api/access/catalog (A1): the areas in display order, each with the labels' keys (`permissions.area.<id>`). */
export interface CatalogArea {
  id: string;
  labelKey: string;
  hintKey?: string;
  group: string;
  actions: AccessAction[];
  ownerOnly?: true;
  adminsOnly?: true | AccessAction[];
  scopes: AccessScope[];
  /** The item kinds each action may be granted on (an area may take two, as Knowledge Bases: bots and spaces). */
  items?: Partial<Record<AccessAction, AccessItemKind[]>>;
}
export interface AccessCatalog { actions: AccessAction[]; areas: CatalogArea[] }

export type BoxState = "role" | "personal-add" | "personal-remove" | "none" | "owner";
export interface Box {
  area: string;
  /** `kind:id`, as `items` lists it. */
  item?: string;
  action: AccessAction;
  state: BoxState;
  effective: boolean;
  /** A held key's scope, from each role that gives it; "audience": a knowledge space's or mapping set's own (Access Map). */
  sources: Array<{ kind: "role"; roleId: string; name: string; scope: AccessScope } | { kind: "audience"; name: string }>;
  personal?: { by: string; at: number };
  /** personal-add on a box with no item: the scope of the person's own allow (sources name only the roles'). */
  scope?: AccessScope;
  mayChange: boolean;
  /** Why it may not change (a §B-3.9 code). */
  code?: string;
}

export interface AccessItem { id: string; name: string; department: string }

/** A person's permissions (A2, A3): their roles, the items the editor sees, every box, and whether the editor may change them. */
export interface PersonAccess {
  person: WirePerson;
  roles: Array<{ id: string; name: string; kind: "app" | "clinic"; from?: "account" | "heads" }>;
  /** Per item kind. */
  items: Partial<Record<AccessItemKind, AccessItem[]>>;
  boxes: Box[];
  version: string;
  editable: boolean;
  readOnlyReason?: "self" | "owner" | "forbidden";
  assignable: Array<{ roleId: string; may: boolean; code?: string }>;
  /** GET /api/access/me only (SPEC-P6 D): the approvals handed to this account that are in effect now, and who handed each over. */
  delegated?: Array<{ key: string; from: string }>;
}

export type BoxChange = { area: string; item?: string; action: AccessAction; set: "add" | "remove" | "clear"; scope?: AccessScope };
export type BulkChange = { kind: "addRole" | "removeRole"; roleId: string } | ({ kind: "box" } & BoxChange);
export interface BulkResult { personId: string; outcome: "changes" | "same" | "refused"; errorKey?: string; errorParams?: object }

export interface RoleSummary {
  id: string;
  name: string;
  description?: string;
  kind: "app" | "clinic";
  fixed?: true;
  people: number;
  personalChanges: number;
}
export interface RoleDetail {
  role: RoleSummary;
  items: PersonAccess["items"];
  boxes: Box[];
  version: string;
  editable: boolean;
  readOnlyReason?: "owner" | "holds" | "forbidden" | "support";
}
/** GET /api/access/roles/:id/people (A11). */
export interface RolePerson { id: string; name: string; email: string; departments: string[]; personalChanges: number }
/** GET /api/access/roles/:id/history (A12): the role's admin activity rows, newest first, as GET /api/admin-activity
 * gives them (fe/desktop/src/lib/activity.ts ActivityEntry). */
export interface RoleHistory {
  entries: Array<{ type: "admin"; at: string; who: string; what: "people"; action: string; target?: { kind: string; id?: string; name?: string };
    changed?: string[]; before?: Record<string, unknown>; after?: Record<string, unknown> }>;
  more: boolean;
}

/** GET /api/access/api-tools (SPEC-P34 P4 §3.3): an API tool checked by role (`registered`), or a configured custom MCP
 * server or task tool that could be; `present` is false once its server or task tool is gone (the row still denies);
 * `auto` marks one the system registered on its first day (S34-2). */
export interface ApiToolRow { id: string; name: string; kind: "task" | "mcp-server" | "mcp-tool"; registered: boolean; present: boolean; auto?: true }

/** A head's request to add someone to a department (G4): GET /api/access/requests, and the 202 of an addition that waits. */
export interface DepartmentRequest {
  id: string;
  department: string;
  person: { id: string; name: string; email: string; status: "active" | "disabled" };
  requestedBy: { id: string; name: string };
  at: number;
  status: "pending" | "approved" | "denied" | "withdrawn";
  /** Listed to a colleague the approval was handed to: the person who handed it (SPEC-P6 D). */
  via?: { id: string; name: string };
}

/** An approval handed to a colleague for a time window (SPEC-P6 D). Names are the person's name, else their address. */
export interface Delegation {
  id: string;
  key: string;
  from: { id: string; name: string };
  to: { id: string; name: string };
  startsAt: number;
  endsAt: number;
  state: "upcoming" | "active" | "paused";
  mayEnd: boolean;
}

/** GET /api/access/delegations. `keys`: what the caller may hand over now (their own permissions); `others`: every other
 * open one, only for access.view at `all`; `limitEditable`: the owner sets `maxDays` (PUT /api/access/delegations/limit). */
export interface DelegationsPage { keys: string[]; given: Delegation[]; received: Delegation[]; others?: Delegation[]; maxDays: number; limitEditable: boolean }

/** Someone's roles or permissions changed: the app reads what it shows again (no ids: §B-3.13). */
export interface AccessFrame { kind: "access" }
/** A department request was made, approved, denied or withdrawn. */
export interface AccessRequestsFrame { kind: "access.requests" }
