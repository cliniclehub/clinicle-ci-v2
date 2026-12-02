// Roles and permissions (docs/features/roles-and-access/SPEC.md §B-3.11 A1 to A16): the catalog and one's own permissions
// (A1, A2); a person's permissions, their clinic roles and their own ticks and unticks (A3, A4); bulk edit, a preview the
// server works out and then all or nothing (A5); the roles, their permissions, people and history (A6 to A12); heads'
// department requests (A13 to A16, permissions/requests.ts). Client routes (permissions/routes.ts) that check the guard
// rails on every write (permissions/guard.ts) at the generation the change was read at, and write one admin-activity row
// per change (§B-3.12), none for a refusal. Writes need a clinic person session or the machine's owner on loopback. Off a
// clinic every one answers 404.
import { randomBytes } from "node:crypto";
import { z } from "zod";

import type { BoxChange, BulkResult, Delegation, DelegationsPage, RolePerson } from "../../shared/access.ts";
import { activityEntries, type AdminActionRow } from "../admin-activity.ts";
import type { PeopleHost } from "../host/people-host.ts";
import { PEOPLE_MAX, type PeopleStore, type Person } from "../people-store.ts";
import type { DelegationUse } from "../permissions/access-host.ts";
import { createRefusal, DELEGABLE_KEYS, parseInstant, revokeRefusal, stateOf, type DelegableKey, type DelegationCode, type DelegationRefusal } from "../permissions/delegations.ts";
import type { DelegationRow } from "../permissions/delegation-store.ts";
import { catalogWire, grantsOfBox, isAppRole, roleHolds } from "../permissions/editor.ts";
import { lastEditorRefusal, LOCAL_EDITOR, writeRefusal, type GrantChange, type GuardChange, type GuardCode, type GuardRefusal, type GuardWorld } from "../permissions/guard.ts";
import { PLATFORM_ROLE_ID, platformResolved } from "../permissions/platform.ts";
import { requestRow, type DepartmentRequests, type RequestRefusal } from "../permissions/requests.ts";
import { holdsAll, resolve, type Resolved } from "../permissions/resolve.ts";
import { PermissionStoreError, type ItemRef, type PermissionWrite, type Subject } from "../permissions/store.ts";
import { createAccessViews, personRows, roleRows, type Editor } from "../permissions/views.ts";
import type { RequestAuth } from "../request-auth.ts";
import { cleanSiteName } from "../sites.ts";
import { userError, type UserErrorKey } from "../user-errors.ts";
import { PASS, type RouteContext, type RouteHandler } from "./table.ts";

const NO_PEOPLE = "Roles, permissions and department requests exist only on a clinic server whose people have accounts.";
const HISTORY_PAGE = 50;

export interface AccessRouteDeps {
  requests: DepartmentRequests;
  /** People are accounts here and someone signs in. */
  active(): boolean;
  record(auth: RequestAuth, row: Omit<AdminActionRow, "at" | "actor">): void;
  people: Pick<PeopleStore, "get" | "byEmail" | "list" | "owner" | "permissions" | "sites">;
  host: Pick<PeopleHost, "held" | "check" | "itemsOf" | "lockedItem" | "personIdOf" | "ownerAuthority" | "isPlatform" | "personOf" | "delegatedTo" | "delegatorHolds">;
  /** Every admin-activity row kept (admin-activity.ts readAdminActivityRange): A12's history. */
  activity(): AdminActionRow[];
  /** The clock a hand-over's window is weighed at; the system clock when absent. */
  now?: () => number;
}

type Refused = RequestRefusal & { errorKey?: UserErrorKey };
const refused = (status: number, key: UserErrorKey, code: string, params?: Record<string, string>): { refused: Refused } =>
  ({ refused: { status, key, code, ...(params ? { params } : {}) } });
export const GUARD_WORDS: Record<GuardCode, UserErrorKey> = {
  access_forbidden: "serverError.access.forbidden", access_self: "serverError.access.self", access_holds_role: "serverError.access.holdsRole",
  access_role_fixed: "serverError.access.roleFixed", access_owner_only: "serverError.access.ownerOnly", access_above_own: "serverError.access.aboveOwn",
  access_admins_only: "serverError.access.adminsOnly", bad_change: "serverError.access.badChange", unknown_item: "serverError.access.unknownItem",
  last_role_editor: "serverError.access.lastEditor", audience_item: "serverError.access.audienceItem", person_not_found: "serverError.people.notFound",
  access_owner_tier: "serverError.access.ownerTier",
};
const delegationRefused = (refusal: DelegationRefusal) => refused(refusal.status, DELEGATION_WORDS[refusal.code], refusal.code, refusal.params).refused;
const guarded = (refusal: GuardRefusal): { refused: Refused } =>
  ({ refused: { status: refusal.status, key: refusal.errorKey ?? GUARD_WORDS[refusal.code], code: refusal.code } });
const FORBIDDEN = refused(403, "serverError.access.forbidden", "access_forbidden");
const NOT_FOUND = refused(404, "serverError.people.notFound", "person_not_found");
const UNKNOWN_ROLE = refused(404, "serverError.access.unknownRole", "unknown_role");
const BAD_NAME = refused(400, "serverError.sites.nameInvalid", "site_name_invalid");
const BAD_CHANGE = refused(400, "serverError.access.badChange", "bad_change");
const STALE = refused(409, "serverError.access.stale", "access_stale");

function storeRefusal(error: unknown, name?: string): { refused: Refused } {
  if (!(error instanceof PermissionStoreError)) throw error;
  switch (error.code) {
    case "access_stale": return STALE;
    case "role_name_taken": return refused(409, "serverError.access.roleNameTaken", "role_name_taken", { name: name?.trim() ?? "" });
    case "role_name_invalid": return refused(400, "serverError.access.roleNameInvalid", "role_name_invalid");
    case "unknown_role": return UNKNOWN_ROLE;
    case "person_not_found": return NOT_FOUND;
    case "limit_reached": return refused(409, "serverError.access.limit", "limit_reached", { max: String(error.max) });
    case "delegation_overlap": return refused(409, "serverError.access.delegationOverlap", "delegation_overlap");
    case "delegation_not_found": return refused(404, "serverError.access.delegationNotFound", "delegation_not_found");
    case "delegation_ended": return refused(409, "serverError.access.delegationEnded", "delegation_ended");
    default: return BAD_CHANGE;
  }
}

const SCOPE = z.enum(["all", "in", "headed", "own"]);
const BOX = z.object({ area: z.string().max(80), item: z.string().max(200).optional(), action: z.string().max(20), set: z.enum(["add", "remove", "clear"]), scope: SCOPE.optional() }).strict();
const IDS = z.array(z.string().min(1).max(64)).max(PEOPLE_MAX);
const PERSON_PATCH = z.object({ version: z.string(), roles: z.object({ add: IDS.optional(), remove: IDS.optional() }).strict().optional(), boxes: z.array(BOX).max(2000).optional() }).strict();
const BULK = z.object({
  people: IDS.min(1), dryRun: z.literal(true).optional(), expect: IDS.optional(),
  change: z.union([z.object({ kind: z.enum(["addRole", "removeRole"]), roleId: z.string().min(1).max(64) }).strict(), BOX.extend({ kind: z.literal("box") }).strict()]),
}).strict();
const DELEGATION_WORDS: Record<DelegationCode, UserErrorKey> = {
  delegation_key: "serverError.access.delegationKey", delegation_self: "serverError.access.delegationSelf", delegation_chain: "serverError.access.delegationChain",
  delegation_not_held: "serverError.access.delegationNotHeld", person_not_found: "serverError.people.notFound", delegate_inactive: "serverError.access.delegateInactive",
  delegate_removed: "serverError.access.delegateRemoved",
  delegation_time: "serverError.access.delegationTime", delegation_too_long: "serverError.access.delegationTooLong", delegation_not_found: "serverError.access.delegationNotFound",
  delegation_ended: "serverError.access.delegationEnded", delegation_owner: "serverError.access.delegationOwner", access_forbidden: "serverError.access.forbidden",
};
const DELEGATION_CREATE = z.object({ key: z.string().max(80), to: z.string().max(254), startsAt: z.string().max(40).optional(), endsAt: z.string().max(40) }).strict();
const DELEGATION_LIMIT = z.object({ maxDays: z.number().int().min(1).max(365) }).strict();
const SITE_PATCH = z.object({ name: z.string() }).strict();
const ROLE_CREATE = z.object({ name: z.string().max(200), description: z.string().max(400).optional(), copyOf: z.string().min(1).max(64).optional() }).strict();
const ROLE_PATCH = z.object({ version: z.string(), name: z.string().max(200).optional(), description: z.string().max(400).optional(), boxes: z.array(BOX).max(2000).optional() }).strict();

export function createAccessRoutes(deps: AccessRouteDeps): RouteHandler {
  const { requests, people, host } = deps;
  const now = deps.now ?? Date.now;
  const store = people.permissions;
  const { worldOf, roleName, roleExists, membersOf, givenOf, personPage, roleDetail, summaries } = createAccessViews({ people, host });
  const failed = ({ json, res }: RouteContext, refusal: Refused, more: Record<string, unknown> = {}) =>
    json(res, refusal.status, { ...userError(refusal.errorKey ?? refusal.key, refusal.params), code: refusal.code, ...more });
  const target = (person: Person) => ({ kind: "person", id: person.id, name: person.email });

  const editorOf = (auth: RequestAuth): Editor | { refused: Refused } => {
    // Clinicle support reads with its fixed role (SPEC-P34 P3 §3.1); it holds no access.edit, so every write is refused.
    const support = auth.kind === "session" && host.isPlatform(auth) ? host.personOf(auth.session) : undefined;
    if (support) return { resolved: platformResolved(host.held(support).facts), facts: null };
    const me = host.personIdOf(auth);
    const person = me ? people.get(me) : undefined;
    if (person) {
      const { facts, resolved } = host.held(person);
      return resolved ? { resolved, facts } : refused(503, "serverError.access.unavailable", "access_unavailable");
    }
    return auth.kind === "loopback" && auth.trust !== "service" && host.ownerAuthority(auth) ? { resolved: LOCAL_EDITOR, facts: null } : FORBIDDEN;
  };
  const guard = (editor: Editor, subject: Subject | null, change: GuardChange, world: GuardWorld) => {
    const refusal = writeRefusal(editor.resolved, subject, change, world);
    return refusal ? guarded(refusal) : null;
  };
  const readRefusal = (editor: Editor) => (resolve(editor.resolved, "access.view").allowed ? null : FORBIDDEN);

  /** A person's change as the writes it makes, with the first guard rail it breaks; no writes when nothing changes. */
  const personChange = (editor: Editor, person: Person, change: { add: readonly string[]; remove: readonly string[]; boxes: readonly BoxChange[] }, world: GuardWorld) => {
    for (const id of [...change.add, ...change.remove]) {
      if (isAppRole(id)) return guarded({ status: 403, code: "access_role_fixed" });
      if (!store.role(id)) return UNKNOWN_ROLE;
    }
    const current = store.rolesOf(person.id);
    for (const id of change.add) { const no = guard(editor, { kind: "role", id }, { kind: "members", add: [person.id], remove: [] }, world); if (no) return no; }
    for (const id of change.remove) { const no = guard(editor, { kind: "role", id }, { kind: "members", add: [], remove: [person.id] }, world); if (no) return no; }
    const rows = store.grantsOf("person", person.id);
    const given = givenOf(host.held(person).facts);
    const set: GrantChange[] = [];
    for (const box of change.boxes) {
      const grants = grantsOfBox({ kind: "person", rows, given }, box);
      if (!grants) return BAD_CHANGE;
      for (const grant of grants) {
        const at = set.findIndex((entry) => entry.key === grant.key && entry.item?.kind === grant.item?.kind && entry.item?.id === grant.item?.id);
        set.splice(at < 0 ? set.length : at, at < 0 ? 0 : 1, grant);
      }
    }
    if (change.boxes.length > 0) { const no = guard(editor, { kind: "person", id: person.id }, { kind: "grants", set }, world); if (no) return no; }
    const added = [...new Set(change.add)].filter((id) => !current.includes(id)), removed = [...new Set(change.remove)].filter((id) => current.includes(id));
    const writes: PermissionWrite[] = [
      ...added.map((roleId): PermissionWrite => ({ kind: "members", roleId, add: [person.id], remove: [] })),
      ...removed.map((roleId): PermissionWrite => ({ kind: "members", roleId, add: [], remove: [person.id] })),
      ...(set.length > 0 ? [{ kind: "grants", subject: { kind: "person", id: person.id }, set } as PermissionWrite] : []),
    ];
    const last = lastEditorRefusal(world, writes);
    if (last) return guarded(last);
    return { writes, added, removed, set, rows };
  };
  const write = (version: number, writes: PermissionWrite[], editor: Editor, name?: string) => {
    try {
      store.write(version, writes.length === 1 ? writes[0]! : { kind: "batch", writes }, editor.facts?.id ?? "cli");
      return null;
    } catch (error) {
      return storeRefusal(error, name);
    }
  };
  const clinicPerson = (id: string) => {
    const person = people.get(id);
    return person && person.role !== "platform" ? person : undefined;
  };

  const nameOf = (person: Pick<Person, "name" | "email">) => person.name || person.email;
  const delegationWire = (row: DelegationRow, me: Resolved, at: number): Delegation => {
    const from = people.get(row.delegatorId), to = people.get(row.delegateId);
    return { id: row.id, key: row.key, from: { id: row.delegatorId, name: from ? nameOf(from) : row.delegatorId }, to: { id: row.delegateId, name: to ? nameOf(to) : row.delegateId },
      startsAt: row.startsAt, endsAt: row.endsAt, state: stateOf(row, at, host.delegatorHolds(row.delegatorId, row.key)),
      mayEnd: !("refused" in revokeRefusal({ row, me, delegatorRole: from?.role, now: at })) };
  };
  const delegationRows = (row: DelegationRow) => {
    const from = people.get(row.delegatorId)!, to = people.get(row.delegateId)!;
    return { delegation: row.id, key: row.key, from: { email: from.email, name: from.name }, to: { email: to.email, name: to.name } };
  };
  /** The three hand-over routes (SPEC-P6 D §3.6): a clinic person's own, and the owner's limit. */
  const delegationRoute = async (ctx: RouteContext, ending: string | undefined) => {
    const { res, method, auth, json } = ctx;
    const body = method === "GET" ? undefined : await ctx.readBody(ctx.req, 4096).catch(() => null);
    const me = host.personIdOf(auth), person = me ? clinicPerson(me) : undefined;
    if (!person) return failed(ctx, FORBIDDEN.refused);
    if (method === "PUT") {
      if (!host.ownerAuthority(auth)) return failed(ctx, refused(403, "serverError.people.ownerOnly", "access_owner_only").refused);
      const parsed = DELEGATION_LIMIT.safeParse(body);
      if (!parsed.success) return failed(ctx, BAD_CHANGE.refused);
      const before = store.maxDays();
      store.setMaxDays(parsed.data.maxDays);
      deps.record(auth, { category: "people", action: "delegation.limit", changed: ["maxDays"], before: { maxDays: before }, after: { maxDays: parsed.data.maxDays } });
      return json(res, 200, { maxDays: parsed.data.maxDays });
    }
    const held = host.held(person).resolved;
    if (!held) return failed(ctx, refused(503, "serverError.access.unavailable", "access_unavailable").refused);
    const at = now();
    if (method === "GET") {
      const open = store.delegations.open(at);
      const of = (rows: DelegationRow[]) => rows.map((row) => delegationWire(row, held, at));
      const page: DelegationsPage = { keys: DELEGABLE_KEYS.filter((key) => resolve(held, key).allowed), given: of(open.filter((row) => row.delegatorId === person.id)),
        received: of(open.filter((row) => row.delegateId === person.id)), maxDays: store.maxDays(), limitEditable: host.ownerAuthority(auth) };
      if (holdsAll(held, "access.view")) page.others = of(open.filter((row) => row.delegatorId !== person.id && row.delegateId !== person.id));
      return json(res, 200, page);
    }
    if (ending === undefined) {
      const parsed = DELEGATION_CREATE.safeParse(body);
      if (!parsed.success) return failed(ctx, BAD_CHANGE.refused);
      const { key, to: named, startsAt: start, endsAt: end } = parsed.data;
      const to = people.get(named) ?? people.byEmail(named);
      const theirs = to && to.role !== "platform" ? host.held(to).resolved : null;
      const startsAt = start === undefined ? at : parseInstant(start), endsAt = parseInstant(end);
      const no = createRefusal({ me: held, heldByDelegation: (DELEGABLE_KEYS as readonly string[]).includes(key) && host.delegatedTo(auth, key as DelegableKey) !== null,
        key, delegate: to, delegateRemoved: !!theirs && resolve(theirs, key).reason === "removed", startsAt, endsAt, now: at, maxDays: store.maxDays() });
      if (no) return failed(ctx, delegationRefused(no));
      let row: DelegationRow;
      try {
        row = store.delegations.create({ key: key as DelegableKey, delegatorId: person.id, delegateId: to!.id, startsAt: startsAt!, endsAt: endsAt! });
      } catch (error) {
        return failed(ctx, storeRefusal(error).refused);
      }
      deps.record(auth, { category: "people", action: "delegation.create", target: target(to!),
        after: { ...delegationRows(row), startsAt: new Date(row.startsAt).toISOString(), endsAt: new Date(row.endsAt).toISOString() } });
      return json(res, 201, { delegation: delegationWire(row, held, at) });
    }
    const row = store.delegations.get(ending);
    if (!row) return failed(ctx, refused(404, "serverError.access.delegationNotFound", "delegation_not_found").refused);
    const standing = revokeRefusal({ row, me: held, delegatorRole: people.get(row.delegatorId)?.role, now: at });
    if ("refused" in standing) return failed(ctx, delegationRefused(standing.refused));
    let ended: DelegationRow;
    try {
      ended = store.delegations.revoke(ending, person.id);
    } catch (error) {
      return failed(ctx, storeRefusal(error).refused);
    }
    deps.record(auth, { category: "people", action: "delegation.revoke", target: target(people.get(ended.delegateId)!), after: { ...delegationRows(ended), by: standing.by } });
    return json(res, 200, { delegation: delegationWire(ended, held, at) });
  };

  return async (ctx) => {
    const { res, path, method, auth, json, url } = ctx;
    const listing = path === "/api/access/requests" && method === "GET";
    const decided = method === "POST" ? /^\/api\/access\/requests\/([\w-]+)\/(approve|deny)$/.exec(path) : null;
    const withdrawn = method === "DELETE" ? /^\/api\/access\/requests\/([\w-]+)$/.exec(path) : null;
    const read = method === "GET" ? /^\/api\/access\/(catalog|me|roles)$/.exec(path) : null;
    const page = method === "GET" || method === "PATCH" ? /^\/api\/access\/people\/(u_[\w-]{16})$/.exec(path) : null;
    const bulk = method === "POST" && path === "/api/access/people/bulk";
    const made = method === "POST" && path === "/api/access/roles";
    const role = method === "GET" || method === "PATCH" || method === "DELETE" ? /^\/api\/access\/roles\/([\w-]+)$/.exec(path) : null;
    const roleList = method === "GET" ? /^\/api\/access\/roles\/([\w-]+)\/(people|history)$/.exec(path) : null;
    const siteRead = method === "GET" && path === "/api/sites";
    const delegating = path === "/api/access/delegations" && (method === "GET" || method === "POST");
    const delegationLimit = method === "PUT" && path === "/api/access/delegations/limit";
    const delegationEnd = method === "POST" ? /^\/api\/access\/delegations\/(dl_[\w-]{16})\/revoke$/.exec(path) : null;
    const siteRename = method === "PUT" && path === "/api/sites/default";
    if (!listing && !delegating && !delegationLimit && !delegationEnd && !siteRead && !siteRename && !decided && !withdrawn && !read && !page && !bulk && !made && !role && !roleList) return PASS;
    if (!deps.active()) return json(res, 404, { error: NO_PEOPLE, code: "no_people" });
    if (delegating || delegationLimit || delegationEnd) return delegationRoute(ctx, delegationEnd?.[1]);
    // The clinic's branch name: the gate asks settings-server (view to read, edit to rename), which only admins hold.
    if (siteRead || siteRename) {
      if (siteRead) {
        const [first] = people.sites.list();
        return json(res, 200, { id: first!.id, name: first!.name });
      }
      const parsed = SITE_PATCH.safeParse(await ctx.readBody(ctx.req, 4096).catch(() => null));
      const name = parsed.success ? cleanSiteName(parsed.data.name) : null;
      if (name === null) return failed(ctx, BAD_NAME.refused);
      // Read after the body: another rename may have been saved while it arrived.
      const [first] = people.sites.list();
      if (name === first!.name) return json(res, 200, { id: first!.id, name });
      const { before, after } = people.sites.renameDefault(name);
      deps.record(auth, { category: "people", action: "site.rename", target: { kind: "site", id: after.id, name: after.name }, changed: ["name"], before: { name: before.name }, after: { name: after.name } });
      return json(res, 200, { id: after.id, name: after.name });
    }
    if (listing) {
      const listed = requests.list(auth);
      return "refused" in listed ? failed(ctx, listed.refused) : json(res, 200, listed);
    }
    if (decided || withdrawn) {
      const id = (decided ?? withdrawn)![1]!, verb = decided?.[2] ?? "withdraw";
      if (verb === "approve") {
        const approved = requests.approve(auth, id);
        if ("refused" in approved) return failed(ctx, approved.refused);
        const { request, team, before, via } = approved;
        const added = team.members.filter((email) => !before.members.includes(email));
        const department = { kind: "department", id: request.department, name: request.department };
        if (added.length) deps.record(auth, { category: "people", action: "team.update", target: department, changed: ["members"], after: { added: { members: added }, removed: {} } });
        deps.record(auth, requestRow("approve", request, via));
        return json(res, 200, { request, team });
      }
      const closed = verb === "deny" ? requests.deny(auth, id) : requests.withdraw(auth, id);
      if ("refused" in closed) return failed(ctx, closed.refused);
      deps.record(auth, requestRow(verb === "deny" ? "deny" : "withdraw", closed.request, "via" in closed ? closed.via as DelegationUse | null : null));
      if (verb === "deny") return json(res, 200, { request: closed.request });
      return void res.writeHead(204).end();
    }
    if (read?.[1] === "catalog") return json(res, 200, catalogWire());
    const asked = editorOf(auth);
    if (read?.[1] === "me") {
      const me = host.personIdOf(auth), person = me ? clinicPerson(me) : undefined;
      if (!person) return failed(ctx, NOT_FOUND.refused);
      if ("refused" in asked) return failed(ctx, asked.refused);
      const delegated = DELEGABLE_KEYS.flatMap((key) => { const use = host.delegatedTo(auth, key); return use ? [{ key, from: use.from.name || use.from.email }] : []; });
      return json(res, 200, { ...personPage(asked, person), ...(delegated.length ? { delegated } : {}) });
    }
    if ("refused" in asked) return failed(ctx, asked.refused);
    const body = method === "GET" || method === "DELETE" ? undefined : await ctx.readBody(ctx.req, 128_000).catch(() => null);
    // §B-3.9: the guard rails weigh the editor as they are once the body is in, not as they were when it began.
    const editor = method === "GET" || method === "DELETE" ? asked : editorOf(auth);
    if ("refused" in editor) return failed(ctx, editor.refused);

    if (page) {
      const person = clinicPerson(page[1]!);
      const no = readRefusal(editor) ?? (person ? null : NOT_FOUND);
      if (no) return failed(ctx, no.refused);
      if (method === "GET") return json(res, 200, personPage(editor, person!));
      const parsed = PERSON_PATCH.safeParse(body);
      if (!parsed.success) return failed(ctx, BAD_CHANGE.refused);
      const version = store.generation();
      if (parsed.data.version !== String(version)) return failed(ctx, STALE.refused, { access: personPage(editor, person!) });
      const change = personChange(editor, person!, { add: parsed.data.roles?.add ?? [], remove: parsed.data.roles?.remove ?? [], boxes: (parsed.data.boxes ?? []) as BoxChange[] }, worldOf(editor));
      if ("refused" in change) return failed(ctx, change.refused);
      if (change.writes.length > 0) {
        const no = write(version, change.writes, editor);
        if (no) return failed(ctx, no.refused);
        if (change.added.length || change.removed.length) deps.record(auth, { category: "people", action: "person.roles.update", target: target(person!), after: { added: change.added, removed: change.removed } });
        if (change.set.length) deps.record(auth, { category: "people", action: "person.permissions.update", target: target(person!), ...personRows(change.rows, change.set) });
      }
      return json(res, 200, personPage(editor, person!));
    }

    if (bulk) {
      const parsed = BULK.safeParse(body);
      const no = readRefusal(editor) ?? (parsed.success ? null : BAD_CHANGE);
      if (no) return failed(ctx, no.refused);
      const { change, dryRun, expect } = parsed.data!;
      const ids = [...new Set(parsed.data!.people)];
      const version = store.generation();
      const world = worldOf(editor);
      const id = `b_${randomBytes(9).toString("base64url")}`;
      const planned = ids.map((personId) => {
        const person = clinicPerson(personId);
        const result = !person ? NOT_FOUND : personChange(editor, person, change.kind === "box"
          ? { add: [], remove: [], boxes: [{ area: change.area, action: change.action as BoxChange["action"], set: change.set, ...(change.item ? { item: change.item } : {}), ...(change.scope ? { scope: change.scope } : {}) }] }
          : { add: change.kind === "addRole" ? [change.roleId] : [], remove: change.kind === "removeRole" ? [change.roleId] : [], boxes: [] }, world);
        const outcome: BulkResult = "refused" in result
          ? { personId, outcome: "refused", errorKey: result.refused.errorKey ?? result.refused.key, ...(result.refused.params ? { errorParams: result.refused.params } : {}) }
          : { personId, outcome: result.writes.length > 0 ? "changes" : "same" };
        return { person, result, outcome };
      });
      const results = planned.map(({ outcome }) => outcome);
      const changing = results.filter((one) => one.outcome === "changes").map((one) => one.personId);
      if (dryRun) return json(res, 200, { results, applied: false });
      if (expect && (expect.length !== changing.length || expect.some((one) => !changing.includes(one)))) return failed(ctx, STALE.refused, { results });
      if (changing.length === 0 || results.some((one) => one.outcome === "refused")) return json(res, 200, { results, applied: false });
      const writes = planned.flatMap(({ result }) => ("refused" in result ? [] : result.writes));
      // A bulk apply is one write: G8 weighs the clinic after all of it, not after each person's part alone.
      const last = lastEditorRefusal(world, writes);
      if (last) return failed(ctx, guarded(last).refused, { results });
      const stale = write(version, writes, editor);
      if (stale) return failed(ctx, stale.refused, stale.refused.code === "access_stale" ? { results } : {});
      for (const { person, result } of planned) {
        if ("refused" in result || result.writes.length === 0) continue;
        deps.record(auth, result.set.length
          ? { category: "people", action: "person.permissions.bulk", target: target(person!), before: personRows(result.rows, result.set).before, after: { ...personRows(result.rows, result.set).after, bulk: id } }
          : { category: "people", action: "person.roles.update", target: target(person!), after: { added: result.added, removed: result.removed, bulk: id } });
      }
      return json(res, 200, { results, applied: true });
    }

    const no = readRefusal(editor);
    if (no) return failed(ctx, no.refused);
    if (read?.[1] === "roles") return json(res, 200, { roles: summaries() });

    if (made) {
      const parsed = ROLE_CREATE.safeParse(body);
      if (!parsed.success) return failed(ctx, BAD_CHANGE.refused);
      const { name, description = "", copyOf } = parsed.data;
      if (copyOf !== undefined && !roleExists(copyOf)) return failed(ctx, UNKNOWN_ROLE.refused);
      if (copyOf === "owner") return failed(ctx, guarded({ status: 403, code: "access_role_fixed" }).refused);
      const id = `r_${randomBytes(12).toString("base64url")}`;
      const world = worldOf(editor);
      const app = copyOf !== undefined && isAppRole(copyOf);
      // An app role's copy is its seed and its edits, written whole: a clinic role holds allows only.
      // Admin's adminsOnly keys come along, for G6a to refuse (S-2).
      const set: GrantChange[] = app ? [...roleHolds(copyOf!, store, copyOf === "admin").entries()].flatMap(([key, held]) => [
        ...[...held.scopes].map((scope): GrantChange => ({ key, scope, effect: "allow" })),
        ...[...held.items].map((item): GrantChange => ({ key, scope: "all", item: { kind: item.slice(0, item.indexOf(":")) as ItemRef["kind"], id: item.slice(item.indexOf(":") + 1) }, effect: "allow" })),
      ]) : [];
      const refusal = guard(editor, null, { kind: "role.create", ...(copyOf && !app ? { copyOf } : {}) }, world) ??
        (app ? guard(editor, { kind: "role", id }, { kind: "grants", set }, world) : null);
      if (refusal) return failed(ctx, refusal.refused);
      const writes: PermissionWrite[] = [{ kind: "role.create", id, name, description, ...(copyOf && !app ? { copyOf } : {}) }, ...(app ? [{ kind: "grants", subject: { kind: "role", id }, set } as PermissionWrite] : [])];
      const stale = write(store.generation(), writes, editor, name);
      if (stale) return failed(ctx, stale.refused);
      deps.record(auth, { category: "people", action: "role.create", target: { kind: "role", id, name: store.role(id)!.name }, after: { name: store.role(id)!.name, ...(copyOf ? { copyOf } : {}) } });
      return json(res, 201, roleDetail(editor, id));
    }

    const id = (role ?? roleList)![1]!;
    // Clinicle support's role is fixed (SPEC-P34 P3 §3.1): shown, never edited, deleted, copied or given people.
    if (id === PLATFORM_ROLE_ID && roleList?.[2] === "people") return failed(ctx, UNKNOWN_ROLE.refused);
    if (id === PLATFORM_ROLE_ID && (method === "PATCH" || method === "DELETE")) return failed(ctx, guarded({ status: 403, code: "access_role_fixed" }).refused);
    if (id !== PLATFORM_ROLE_ID && !roleExists(id)) return failed(ctx, UNKNOWN_ROLE.refused);
    if (roleList?.[2] === "people") {
      return json(res, 200, { people: membersOf(id).map((person): RolePerson => ({ id: person.id, name: person.name, email: person.email,
        departments: [...host.held(person).facts.departments], personalChanges: store.grantsOf("person", person.id).length })) });
    }
    if (roleList) {
      const raw = url.searchParams.get("before");
      const before = raw === null ? Infinity : Date.parse(raw);
      if (Number.isNaN(before)) return failed(ctx, BAD_CHANGE.refused);
      const rows = deps.activity().filter((row) => row.category === "people" && row.target?.kind === "role" && row.target.id === id && Date.parse(row.at) < before);
      const entries = activityEntries([], rows, { what: "people" });
      return json(res, 200, { entries: entries.slice(0, HISTORY_PAGE), more: entries.length > HISTORY_PAGE });
    }
    if (method === "GET") return json(res, 200, roleDetail(editor, id));
    const world = worldOf(editor);
    if (method === "DELETE") {
      const refusal = guard(editor, { kind: "role", id }, { kind: "role.delete" }, world);
      if (refusal) return failed(ctx, refusal.refused);
      const named = roleName(id)!, count = store.membersOf(id).length;
      const stale = write(store.generation(), [{ kind: "role.delete", id }], editor);
      if (stale) return failed(ctx, stale.refused);
      deps.record(auth, { category: "people", action: "role.delete", target: { kind: "role", id, name: named }, before: { name: named, people: count } });
      return void res.writeHead(204).end();
    }
    const parsed = ROLE_PATCH.safeParse(body);
    if (!parsed.success) return failed(ctx, BAD_CHANGE.refused);
    const version = store.generation();
    if (parsed.data.version !== String(version)) return failed(ctx, STALE.refused, { access: roleDetail(editor, id) });
    const { name, description, boxes } = parsed.data;
    const current = store.role(id);
    const renamed = name !== undefined || description !== undefined;
    const rows = id === "owner" ? [] : store.grantsOf("role", id);
    const set: GrantChange[] = [];
    for (const box of (boxes ?? []) as BoxChange[]) {
      const grants = grantsOfBox({ kind: "role", id, rows }, box);
      if (!grants) return failed(ctx, BAD_CHANGE.refused);
      set.push(...grants);
    }
    const refusal = (renamed || !boxes ? guard(editor, { kind: "role", id }, { kind: "role.update" }, world) : null) ??
      (boxes ? guard(editor, { kind: "role", id }, { kind: "grants", set }, world) : null);
    if (refusal) return failed(ctx, refusal.refused);
    const changed = [...(name !== undefined && name.trim() !== current?.name ? ["name"] : []), ...(description !== undefined && description !== current?.description ? ["description"] : []),
      ...(set.length > 0 ? ["permissions"] : [])];
    const writes: PermissionWrite[] = [...(renamed ? [{ kind: "role.update", id, ...(name !== undefined ? { name } : {}), ...(description !== undefined ? { description } : {}) } as PermissionWrite] : []),
      ...(set.length > 0 ? [{ kind: "grants", subject: { kind: "role", id }, set } as PermissionWrite] : [])];
    if (writes.length > 0) {
      const stale = write(version, writes, editor, name);
      if (stale) return failed(ctx, stale.refused);
    }
    if (changed.length > 0) {
      const after = store.role(id);
      const permissions = set.length > 0 ? roleRows(rows, set) : null;
      const pick = (role: typeof current) => ({ ...(changed.includes("name") ? { name: role?.name } : {}), ...(changed.includes("description") ? { description: role?.description } : {}) });
      deps.record(auth, { category: "people", action: "role.update", target: { kind: "role", id, name: roleName(id)! }, changed,
        before: { ...pick(current), ...permissions?.before }, after: { ...pick(after), ...permissions?.after } });
    }
    return json(res, 200, roleDetail(editor, id));
  };
}
