// The clinic's permission edits in people.db (docs/features/roles-and-access/SPEC.md §B-3.2): clinic roles and their
// members, the ticks and unticks on the seeded app roles and on people, heads' pending department additions (G4),
// who created a routine (S-7), the API tools checked by role (SPEC-P34 P4 §3.1) and the role mapping file's aliases
// (SPEC-LEFTOVERS L8). Made by createPeopleStore on its own
// handle and transaction, reached as `people.permissions`. It checks shape only; the guard rails run before a write.
// Every permission write bumps `permissions_generation` in its transaction and tells people's listeners once, after
// COMMIT. A row it cannot parse fails closed (S-8): an allow is ignored, a deny removes the whole key.
import { randomBytes } from "node:crypto";
import { API_TOOL_ID } from "./api-tools.ts";
import type { ScopedDb } from "../tenancy/scoped.ts";
import { createDelegationStore, type DelegationStore } from "./delegation-store.ts";
import { permission, type ItemKind, type PermissionKey, type Scope } from "./catalog.ts";

/** The `clinic.access.*` settings' defaults. */
export interface AccessLimits { rolesMax: number; grantsPerSubjectMax: number; pendingRequestsMax: number; apiToolsMax: number }
export const ACCESS_LIMITS: AccessLimits = { rolesMax: 500, grantsPerSubjectMax: 2000, pendingRequestsMax: 1000, apiToolsMax: 100 };

/** The app roles whose seeds take stored deltas (allow or deny); any other role subject is a clinic role, allows only. */
const APP_ROLES: readonly string[] = ["admin", "head", "staff"];
const ROLE_ID = /^r_[\w-]{16}$/;
const NAME_MAX = 60;
const MAX_DAYS_DEFAULT = 30;
const MAX_DAYS_META = "delegation_max_days";
const API_TOOL_NAME_MAX = 100;
const DESCRIPTION_MAX = 200;

export interface Subject { kind: "role" | "person"; id: string }
export interface ItemRef { kind: ItemKind; id: string }
export interface StoredGrant { key: PermissionKey; scope: Scope; item?: ItemRef; effect: "allow" | "deny" }
/** An API tool checked by role (SPEC-P34 P4 §3.1). */
export interface ApiToolRow { id: string; name: string; createdAt: number; createdBy: string }
/** A role mapping file's alias (SPEC-LEFTOVERS L8): a staff-list role name for several clinic roles. */
export interface RoleAlias { name: string; roleIds: string[] }
export interface PermissionRole { id: string; name: string; description: string; createdAt: number; createdBy: string; updatedAt: number; updatedBy: string }
export type RequestStatus = "pending" | "approved" | "denied" | "withdrawn";
export interface DepartmentRequest {
  id: string;
  department: string;
  personId: string;
  requestedBy: string;
  requestedAt: number;
  status: RequestStatus;
  decidedBy: string | null;
  decidedAt: number | null;
}

export type PermissionWrite =
  | { kind: "grants"; subject: Subject; set: Array<{ key: PermissionKey; scope: Scope; item?: ItemRef; effect: "allow" | "deny" | "clear" }> }
  | { kind: "members"; roleId: string; add: string[]; remove: string[] }
  | { kind: "role.create"; id: string; name: string; description: string; copyOf?: string }
  | { kind: "role.update"; id: string; name?: string; description?: string }
  | { kind: "role.delete"; id: string }
  /** SPEC-P34 P4 §3.1: register an API tool (or rename one), or stop checking it. */
  | { kind: "apiTool.set"; id: string; name: string }
  | { kind: "apiTool.delete"; id: string }
  /** SPEC-LEFTOVERS L8: the role import's aliases, replacing every saved one. */
  | { kind: "aliases.set"; aliases: RoleAlias[] }
  /** Bulk edit: all or nothing. */
  | { kind: "batch"; writes: PermissionWrite[] };

export interface PermissionStore {
  generation(): number;
  /** Live clinic roles, in the order they were made. */
  roles(): PermissionRole[];
  role(id: string): PermissionRole | undefined;
  grantsOf(kind: "role" | "person", id: string): StoredGrant[];
  /** Live clinic role ids. */
  rolesOf(personId: string): string[];
  membersOf(roleId: string): string[];
  /** The API tools checked by role, in the order they were registered. */
  apiTools(): ApiToolRow[];
  /** The saved role aliases, in the order they were saved; a deleted role's id stays in its alias. */
  aliases(): RoleAlias[];
  /** The approvals handed to a colleague for a window (SPEC-P6 D); they change no grant and never move the generation. */
  delegations: DelegationStore;
  /** The longest hand-over in days: `people_meta.delegation_max_days`, 30 until the owner sets it (SPEC-P6 S6-8). */
  maxDays(): number;
  /** Sets it (1 to 365, a whole number, else bad_change); the next frames() yields `access`. */
  setMaxDays(days: number): void;
  /** One transaction: the change, the generation bump, then listeners. Throws PermissionStoreError. */
  write(expectGeneration: number, change: PermissionWrite, by: string): number;
  requests(filter: { status?: RequestStatus; requestedBy?: string }): DepartmentRequest[];
  request(id: string): DepartmentRequest | undefined;
  /** The pending request for this person and department, opened if there is none. */
  openRequest(input: { department: string; personId: string; by: string }): { request: DepartmentRequest; created: boolean };
  closeRequest(id: string, status: "approved" | "denied" | "withdrawn", by: string): DepartmentRequest;
  /** A department was renamed: its pending requests go with it (any still pending under the new name were a deleted
   * department's, withdrawn by `system`). */
  renameRequests(from: string, to: string): void;
  /** A department was deleted: its pending requests are withdrawn by `system`. */
  withdrawRequests(department: string): void;
  /** people.id of the routine's creator. */
  routineAuthor(routineId: string): string | undefined;
  /** The creator stays: a second record changes nothing. */
  recordRoutineAuthor(routineId: string, personId: string): void;
  forgetRoutineAuthor(routineId: string): void;
  /** §B-3.13's live frames, what changed since the last call: `access` after a permission write (the command line's
   * too) or a hand-over created, ended or reaching a window edge, `access.requests` after a request was opened or closed here. */
  frames(): Array<"access" | "access.requests">;
}

export type PermissionStoreErrorCode =
  | "access_stale" | "role_name_taken" | "role_name_invalid" | "unknown_role" | "limit_reached" | "bad_change" | "request_not_found" | "request_closed"
  | "api_tool_unknown" | "person_not_found" | "delegation_overlap" | "delegation_not_found" | "delegation_ended";

export class PermissionStoreError extends Error {
  readonly code: PermissionStoreErrorCode;
  /** The limit, for limit_reached. */
  readonly max?: number;
  constructor(code: PermissionStoreErrorCode, message: string, max?: number) {
    super(message);
    this.name = "PermissionStoreError";
    this.code = code;
    if (max !== undefined) this.max = max;
  }
}

type GrantRow = { permission: string; scope: string; item_kind: string | null; item_id: string | null; effect: string };
type RoleRow = { id: string; name: string; description: string; created_at: number; created_by: string; updated_at: number; updated_by: string };
type RequestRow = { id: string; department: string; person_id: string; requested_by: string; requested_at: number; status: RequestStatus; decided_by: string | null; decided_at: number | null };

const roleOf = (row: RoleRow): PermissionRole => ({
  id: row.id, name: row.name, description: row.description, createdAt: row.created_at, createdBy: row.created_by, updatedAt: row.updated_at, updatedBy: row.updated_by,
});
const requestOf = (row: RequestRow): DepartmentRequest => ({
  id: row.id, department: row.department, personId: row.person_id, requestedBy: row.requested_by, requestedAt: row.requested_at, status: row.status,
  decidedBy: row.decided_by, decidedAt: row.decided_at,
});

/** S-8: a row of an unknown or retired key is ignored; a scope, item or effect the key does not take ignores an allow and
 * turns a deny into a deny of the whole key, so a damaged untick never hands back what an admin removed. */
function grantOf(row: GrantRow): StoredGrant | null {
  const def = permission(row.permission);
  if (!def) return null;
  const item = row.item_kind === null ? row.item_id === null : (def.items ?? []).includes(row.item_kind as ItemKind) && typeof row.item_id === "string" && row.item_id !== "";
  const scope = def.scopes.includes(row.scope as Scope) && (row.item_kind === null || row.scope === "all");
  if (item && scope && (row.effect === "allow" || row.effect === "deny")) {
    return { key: def.key, scope: row.scope as Scope, ...(row.item_kind === null ? {} : { item: { kind: row.item_kind as ItemKind, id: row.item_id! } }), effect: row.effect };
  }
  return row.effect === "allow" ? null : { key: def.key, scope: "all", effect: "deny" };
}

/** The saved role aliases from their rows in the order they were saved: the store's, and the staff-list command line's
 * read-only read. */
export function roleAliases(rows: Array<{ name: string; role_id: string }>): RoleAlias[] {
  const aliases = new Map<string, string[]>();
  for (const row of rows) aliases.set(row.name, [...(aliases.get(row.name) ?? []), row.role_id]);
  return [...aliases].map(([name, roleIds]) => ({ name, roleIds }));
}

const refuse = (code: PermissionStoreErrorCode, message: string, max?: number) => new PermissionStoreError(code, message, max);
const text = (value: unknown, min: number, max: number) => typeof value === "string" && value.length >= min && value.length <= max;

export function createPermissionStore(sql: ScopedDb, deps: {
  now: () => number;
  /** people's: nested calls join the outer transaction. */
  transaction: <T>(write: () => T) => T;
  /** people's listeners, told at once outside a transaction. */
  changed: () => void;
  limits?: () => Partial<AccessLimits> | undefined;
  membersMax: number;
}): PermissionStore {
  const { now, transaction, changed } = deps;
  const limit = (name: keyof AccessLimits) => deps.limits?.()?.[name] ?? ACCESS_LIMITS[name];
  const count = (query: string, ...params: string[]) => sql.get<{ n: number }>(query, ...params)!.n;
  const generation = () => Number(sql.get<{ value: string }>("SELECT value FROM people_meta WHERE key = 'permissions_generation' AND workspace_id = :ws")?.value ?? 0);
  const liveRole = (id: string) => sql.get<RoleRow>("SELECT * FROM permission_roles WHERE id = ? AND deleted_at IS NULL AND workspace_id = :ws", id);
  // T12: a write that names a person names one of this clinic.
  const person = (id: string) => {
    if (!sql.get("SELECT 1 FROM people WHERE id = ? AND workspace_id = :ws", id)) throw refuse("person_not_found", "no such person");
  };
  const live = (id: string): RoleRow => {
    const row = liveRole(id);
    if (!row) throw refuse("unknown_role", "no such role");
    return row;
  };
  const roleName = (name: unknown, except: string | null) => {
    const trimmed = typeof name === "string" ? name.trim() : "";
    if (trimmed.length < 1 || trimmed.length > NAME_MAX) throw refuse("role_name_invalid", `a role's name is 1 to ${NAME_MAX} characters`);
    if (sql.get("SELECT 1 FROM permission_roles WHERE lower(trim(name)) = lower(?) AND deleted_at IS NULL AND id IS NOT ? AND workspace_id = :ws", trimmed, except)) {
      throw refuse("role_name_taken", "another role has this name");
    }
    return trimmed;
  };
  const description = (value: unknown) => {
    if (!text(value, 0, DESCRIPTION_MAX)) throw refuse("bad_change", `a role's description is at most ${DESCRIPTION_MAX} characters`);
    return value as string;
  };
  const subjectCount = (subject: Subject) => count("SELECT count(*) AS n FROM permission_grants WHERE subject_kind = ? AND subject_id = ? AND workspace_id = :ws", subject.kind, subject.id) +
    (subject.kind === "role" ? count("SELECT count(*) AS n FROM permission_role_items WHERE role_id = ? AND workspace_id = :ws", subject.id) : 0);
  const request = (id: string) => sql.get<RequestRow>("SELECT * FROM department_requests WHERE id = ? AND workspace_id = :ws", id);
  let told = generation();
  let requestsMoved = false;
  let delegationsMoved = false;
  const moved = () => {
    delegationsMoved = true;
    changed();
  };

  const apply = (change: PermissionWrite, by: string, at: number): void => {
    switch (change.kind) {
      case "grants": {
        const { subject } = change;
        const appRole = subject.kind === "role" && APP_ROLES.includes(subject.id);
        if (subject.kind === "role") {
          if (!appRole) live(subject.id);
        } else if (subject.kind !== "person" || !text(subject.id, 1, 64)) throw refuse("bad_change", "no such subject");
        else person(subject.id);
        const before = subjectCount(subject);
        for (const entry of change.set) {
          const def = permission(entry.key);
          const item = entry.item;
          if (!def || def.hidden || def.ownerOnly || !def.scopes.includes(entry.scope) || !["allow", "deny", "clear"].includes(entry.effect) ||
            (item && (!(def.items ?? []).includes(item.kind) || entry.scope !== "all" || !text(item.id, 1, 128)))) {
            throw refuse("bad_change", `${String(entry.key)} cannot be set this way`);
          }
          // A clinic role is stored whole (allows only); a knowledge space's or mapping set's allows live in its audience, and
          // a clinic role's beside it, in permission_role_items (SPEC-P34 P4 §3.1).
          const clinicRole = subject.kind === "role" && !appRole;
          const audience = item?.kind === "knowledge-space" || item?.kind === "mapping-set";
          if (entry.effect === "deny" && clinicRole) throw refuse("bad_change", "a clinic role holds allows only");
          if (entry.effect !== "clear" && audience && !(entry.effect === "deny" && subject.kind === "person") && !clinicRole) {
            throw refuse("bad_change", "only a person's untick of this item is stored here");
          }
          sql.run("DELETE FROM permission_grants WHERE subject_kind = ? AND subject_id = ? AND permission = ? AND ifnull(item_kind, '') = ? AND ifnull(item_id, '') = ? AND workspace_id = :ws",
            subject.kind, subject.id, entry.key, item?.kind ?? "", item?.id ?? "");
          if (clinicRole && audience) {
            sql.run("DELETE FROM permission_role_items WHERE role_id = ? AND permission = ? AND item_kind = ? AND item_id = ? AND workspace_id = :ws", subject.id, entry.key, item!.kind, item!.id);
            if (entry.effect === "allow") {
              sql.run("INSERT INTO permission_role_items (role_id, permission, item_kind, item_id, created_at, created_by, workspace_id) VALUES (?, ?, ?, ?, ?, ?, :ws)",
                subject.id, entry.key, item!.kind, item!.id, at, by);
            }
            continue;
          }
          if (entry.effect === "clear") continue;
          sql.run("INSERT INTO permission_grants (subject_kind, subject_id, permission, scope, item_kind, item_id, effect, created_at, created_by, workspace_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, :ws)",
            subject.kind, subject.id, entry.key, entry.scope, item?.kind ?? null, item?.id ?? null, entry.effect, at, by);
        }
        const after = subjectCount(subject);
        const max = limit("grantsPerSubjectMax");
        if (after > max && after > before) throw refuse("limit_reached", `at most ${max} permissions per role or person`, max);
        return;
      }
      case "members": {
        live(change.roleId);
        const before = count("SELECT count(*) AS n FROM permission_role_members WHERE role_id = ? AND workspace_id = :ws", change.roleId);
        for (const personId of change.add) {
          if (!text(personId, 1, 64)) throw refuse("bad_change", "no such person");
          person(personId);
          sql.run("INSERT OR IGNORE INTO permission_role_members (role_id, person_id, added_at, added_by, workspace_id) VALUES (?, ?, ?, ?, :ws)", change.roleId, personId, at, by);
        }
        for (const personId of change.remove) sql.run("DELETE FROM permission_role_members WHERE role_id = ? AND person_id = ? AND workspace_id = :ws", change.roleId, personId);
        const after = count("SELECT count(*) AS n FROM permission_role_members WHERE role_id = ? AND workspace_id = :ws", change.roleId);
        if (after > deps.membersMax && after > before) throw refuse("limit_reached", `at most ${deps.membersMax} people per role`, deps.membersMax);
        return;
      }
      case "role.create": {
        // Ids are never reused, a deleted role's included.
        if (typeof change.id !== "string" || !ROLE_ID.test(change.id) || sql.get("SELECT 1 FROM permission_roles WHERE id = ? AND workspace_id = :ws", change.id)) {
          throw refuse("bad_change", "a new role needs a new id");
        }
        const name = roleName(change.name, null);
        const about = description(change.description);
        const max = limit("rolesMax");
        if (count("SELECT count(*) AS n FROM permission_roles WHERE deleted_at IS NULL AND workspace_id = :ws") >= max) throw refuse("limit_reached", `at most ${max} roles`, max);
        if (change.copyOf !== undefined) live(change.copyOf);
        sql.run("INSERT INTO permission_roles (id, name, description, created_at, created_by, updated_at, updated_by, workspace_id) VALUES (?, ?, ?, ?, ?, ?, ?, :ws)",
          change.id, name, about, at, by, at, by);
        if (change.copyOf !== undefined) {
          sql.run(`INSERT INTO permission_grants (subject_kind, subject_id, permission, scope, item_kind, item_id, effect, created_at, created_by, workspace_id)
            SELECT 'role', ?, permission, scope, item_kind, item_id, effect, ?, ?, :ws FROM permission_grants WHERE subject_kind = 'role' AND subject_id = ? AND workspace_id = :ws ORDER BY id`,
          change.id, at, by, change.copyOf);
          sql.run(`INSERT INTO permission_role_items (role_id, permission, item_kind, item_id, created_at, created_by, workspace_id)
            SELECT ?, permission, item_kind, item_id, ?, ?, :ws FROM permission_role_items WHERE role_id = ? AND workspace_id = :ws ORDER BY rowid`, change.id, at, by, change.copyOf);
          const max = limit("grantsPerSubjectMax");
          if (subjectCount({ kind: "role", id: change.id }) > max) throw refuse("limit_reached", `at most ${max} permissions per role or person`, max);
        }
        return;
      }
      case "role.update": {
        const current = live(change.id);
        const name = change.name === undefined ? current.name : roleName(change.name, change.id);
        const about = change.description === undefined ? current.description : description(change.description);
        sql.run("UPDATE permission_roles SET name = ?, description = ?, updated_at = ?, updated_by = ? WHERE id = ? AND workspace_id = :ws", name, about, at, by, change.id);
        return;
      }
      case "role.delete": {
        live(change.id);
        sql.run("UPDATE permission_roles SET deleted_at = ?, updated_at = ?, updated_by = ? WHERE id = ? AND workspace_id = :ws", at, at, by, change.id);
        sql.run("DELETE FROM permission_role_members WHERE role_id = ? AND workspace_id = :ws", change.id);
        sql.run("DELETE FROM permission_grants WHERE subject_kind = 'role' AND subject_id = ? AND workspace_id = :ws", change.id);
        sql.run("DELETE FROM permission_role_items WHERE role_id = ? AND workspace_id = :ws", change.id);
        return;
      }
      case "apiTool.set": {
        const name = typeof change.name === "string" ? change.name.trim() : "";
        if (typeof change.id !== "string" || !API_TOOL_ID.test(change.id) || name.length < 1 || name.length > API_TOOL_NAME_MAX) {
          throw refuse("bad_change", `an API tool needs a tool_ or mcp: id and a name of 1 to ${API_TOOL_NAME_MAX} characters`);
        }
        const max = limit("apiToolsMax");
        // The system's registration of a new connection (S34-2) is not refused at the limit: refusing it would leave the
        // connection unchecked for everyone. The limit caps what people register.
        if (by !== "system" && !sql.get("SELECT 1 FROM permission_api_tools WHERE id = ? AND workspace_id = :ws", change.id) && count("SELECT count(*) AS n FROM permission_api_tools WHERE workspace_id = :ws") >= max) {
          throw refuse("limit_reached", `at most ${max} API tools checked by role`, max);
        }
        sql.run("INSERT INTO permission_api_tools (id, name, created_at, created_by, workspace_id) VALUES (?, ?, ?, ?, :ws) ON CONFLICT (id) DO UPDATE SET name = excluded.name WHERE permission_api_tools.workspace_id = :ws",
          change.id, name, at, by);
        return;
      }
      case "apiTool.delete":
        if (sql.run("DELETE FROM permission_api_tools WHERE id = ? AND workspace_id = :ws", change.id).changes === 0) throw refuse("api_tool_unknown", "no such API tool");
        return;
      case "aliases.set": {
        if (!Array.isArray(change.aliases)) throw refuse("bad_change", "aliases are a list");
        sql.run("DELETE FROM permission_role_aliases WHERE workspace_id = :ws");
        const names = new Set<string>();
        for (const alias of change.aliases) {
          const name = typeof alias?.name === "string" ? alias.name.trim() : "";
          const ids = Array.isArray(alias?.roleIds) ? alias.roleIds : [];
          if (name.length < 1 || name.length > NAME_MAX || names.has(name.toLowerCase()) || ids.length === 0 || new Set(ids).size !== ids.length || ids.some((id) => typeof id !== "string")) {
            throw refuse("bad_change", `an alias needs a name of 1 to ${NAME_MAX} characters, once, and its roles, each once`);
          }
          names.add(name.toLowerCase());
          for (const id of ids) {
            live(id);
            sql.run("INSERT INTO permission_role_aliases (name, role_id, created_at, created_by, workspace_id) VALUES (?, ?, ?, ?, :ws)", name, id, at, by);
          }
        }
        return;
      }
      case "batch":
        for (const write of change.writes) apply(write, by, at);
        return;
      default:
        throw refuse("bad_change", "no such change");
    }
  };

  return {
    generation,
    delegations: createDelegationStore(sql, { now, transaction, person, moved }),
    maxDays() {
      const days = Number(sql.get<{ value: string }>("SELECT value FROM people_meta WHERE key = ? AND workspace_id = :ws", MAX_DAYS_META)?.value);
      return Number.isInteger(days) && days >= 1 && days <= 365 ? days : MAX_DAYS_DEFAULT;
    },
    setMaxDays(days) {
      if (!Number.isInteger(days) || days < 1 || days > 365) throw refuse("bad_change", "the longest hand-over is 1 to 365 days");
      sql.run("INSERT INTO people_meta (key, value, workspace_id) VALUES (?, ?, :ws) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE people_meta.workspace_id = :ws",
        MAX_DAYS_META, String(days));
      moved();
    },
    roles: () => sql.all<RoleRow>("SELECT * FROM permission_roles WHERE deleted_at IS NULL AND workspace_id = :ws ORDER BY created_at, rowid").map(roleOf),
    role: (id) => {
      const row = liveRole(id);
      return row ? roleOf(row) : undefined;
    },
    grantsOf(kind, id) {
      if (kind === "role" && !APP_ROLES.includes(id) && !liveRole(id)) return [];
      const rows = sql.all<GrantRow>("SELECT permission, scope, item_kind, item_id, effect FROM permission_grants WHERE subject_kind = ? AND subject_id = ? AND workspace_id = :ws ORDER BY id", kind, id);
      // A clinic role's knowledge spaces and mapping sets (SPEC-P34 P4 §3.1), as allows of the item.
      const items = kind === "role" && !APP_ROLES.includes(id) ? sql.all<GrantRow>(`SELECT permission, 'all' AS scope, item_kind, item_id, 'allow' AS effect FROM permission_role_items
        WHERE role_id = ? AND workspace_id = :ws ORDER BY rowid`, id) : [];
      return [...rows, ...items].flatMap((row) => grantOf(row) ?? []);
    },
    rolesOf: (personId) => sql.all<{ id: string }>(`SELECT m.role_id AS id FROM permission_role_members m JOIN permission_roles r ON r.id = m.role_id AND r.deleted_at IS NULL AND r.workspace_id = :ws
      WHERE m.person_id = ? AND m.workspace_id = :ws ORDER BY m.rowid`, personId).map((row) => row.id),
    membersOf: (roleId) => sql.all<{ id: string }>(`SELECT m.person_id AS id FROM permission_role_members m JOIN permission_roles r ON r.id = m.role_id AND r.deleted_at IS NULL AND r.workspace_id = :ws
      WHERE m.role_id = ? AND m.workspace_id = :ws ORDER BY m.rowid`, roleId).map((row) => row.id),
    apiTools: () => sql.all<{ id: string; name: string; created_at: number; created_by: string }>("SELECT id, name, created_at, created_by FROM permission_api_tools WHERE workspace_id = :ws ORDER BY rowid")
      .map((row) => ({ id: row.id, name: row.name, createdAt: row.created_at, createdBy: row.created_by })),
    aliases: () => roleAliases(sql.all<{ name: string; role_id: string }>("SELECT name, role_id FROM permission_role_aliases WHERE workspace_id = :ws ORDER BY rowid")),
    write(expectGeneration, change, by) {
      const next = transaction(() => {
        const current = generation();
        if (expectGeneration !== current) throw refuse("access_stale", "permissions changed since they were read");
        apply(change, by, now());
        sql.run("UPDATE people_meta SET value = ? WHERE key = 'permissions_generation' AND workspace_id = :ws", String(current + 1));
        return current + 1;
      });
      changed();
      return next;
    },
    requests: ({ status, requestedBy }) => sql.all<RequestRow>(`SELECT * FROM department_requests WHERE (:status IS NULL OR status = :status) AND (:by IS NULL OR requested_by = :by) AND workspace_id = :ws
      ORDER BY requested_at, rowid`, { status: status ?? null, by: requestedBy ?? null }).map(requestOf),
    request: (id) => {
      const row = request(id);
      return row ? requestOf(row) : undefined;
    },
    openRequest({ department, personId, by }) {
      const opened = transaction(() => {
        person(personId);
        const pending = sql.get<RequestRow>("SELECT * FROM department_requests WHERE department = ? AND person_id = ? AND status = 'pending' AND workspace_id = :ws", department, personId);
        if (pending) return { request: requestOf(pending), created: false };
        const max = limit("pendingRequestsMax");
        if (count("SELECT count(*) AS n FROM department_requests WHERE status = 'pending' AND workspace_id = :ws") >= max) throw refuse("limit_reached", `at most ${max} pending requests`, max);
        const id = `dr_${randomBytes(12).toString("base64url")}`;
        sql.run("INSERT INTO department_requests (id, department, person_id, requested_by, requested_at, status, workspace_id) VALUES (?, ?, ?, ?, ?, 'pending', :ws)",
          id, department, personId, by, now());
        return { request: requestOf(request(id)!), created: true };
      });
      if (opened.created) {
        requestsMoved = true;
        changed();
      }
      return opened;
    },
    closeRequest(id, status, by) {
      const closed = transaction(() => {
        const current = request(id);
        if (!current) throw refuse("request_not_found", "no such request");
        if (current.status !== "pending") throw refuse("request_closed", "this request is already closed");
        sql.run("UPDATE department_requests SET status = ?, decided_by = ?, decided_at = ? WHERE id = ? AND workspace_id = :ws", status, by, now(), id);
        return requestOf(request(id)!);
      });
      requestsMoved = true;
      changed();
      return closed;
    },
    renameRequests(from, to) {
      if (from === to) return;
      const moved = transaction(() => {
        const at = now();
        const stale = Number(sql.run("UPDATE department_requests SET status = 'withdrawn', decided_by = 'system', decided_at = ? WHERE department = ? AND status = 'pending' AND workspace_id = :ws", at, to).changes);
        return stale + Number(sql.run("UPDATE department_requests SET department = ? WHERE department = ? AND status = 'pending' AND workspace_id = :ws", to, from).changes);
      });
      if (moved > 0) {
        requestsMoved = true;
        changed();
      }
    },
    withdrawRequests(department) {
      const closed = sql.run("UPDATE department_requests SET status = 'withdrawn', decided_by = 'system', decided_at = ? WHERE department = ? AND status = 'pending' AND workspace_id = :ws", now(), department).changes;
      if (closed > 0) {
        requestsMoved = true;
        changed();
      }
    },
    routineAuthor: (routineId) => sql.get<{ person_id: string }>("SELECT person_id FROM routine_authors WHERE routine_id = ? AND workspace_id = :ws", routineId)?.person_id,
    recordRoutineAuthor(routineId, personId) {
      if (sql.run("INSERT OR IGNORE INTO routine_authors (routine_id, person_id, created_at, workspace_id) VALUES (?, ?, ?, :ws)", routineId, personId, now()).changes > 0) changed();
    },
    forgetRoutineAuthor(routineId) {
      if (sql.run("DELETE FROM routine_authors WHERE routine_id = ? AND workspace_id = :ws", routineId).changes > 0) changed();
    },
    frames() {
      const current = generation();
      const frames: Array<"access" | "access.requests"> = [...(current !== told || delegationsMoved ? ["access" as const] : []), ...(requestsMoved ? ["access.requests" as const] : [])];
      told = current;
      requestsMoved = false;
      delegationsMoved = false;
      return frames;
    },
  };
}
