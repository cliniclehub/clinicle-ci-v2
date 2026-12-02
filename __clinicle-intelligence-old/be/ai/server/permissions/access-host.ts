// The gate's live side (docs/features/roles-and-access/SPEC.md §B-3.6, S-8, S-9): who a session is to the permission
// check, what that person holds (one Resolved each, emptied on every people.db commit), and the gate's answer for one
// request, and for a handler (allows, §B-3.5). Every session that is not a clinic person's keeps today's check (`legacy`).
// Also the person's viewer and walls (S-3, S-6), a tool call's check for the person a turn acts for (S-5, §B-3.8) and
// the agent platform's per-item unticks (§B-3.7 item 6), and who created a routine (S-7, G2). Clinicle support's session
// is answered from its fixed role alone (SPEC-P34.md P3 §3.1, permissions/platform.ts), and every tool is refused it.
// The API tools checked by role (SPEC-P34 P4 §3.2, S34-2): who may use a registered one, the turn's tool scope without the
// registered MCP servers and tools its asker does not hold, and a connection added on a clinic registered from its first day.
// An approval handed to a colleague (SPEC-P6 D §3.3, §3.5, §3.9) is asked only at its two decision points, with the time
// read then, and never enters `Resolved`; one timer tells open apps when a window starts or ends.
import type { ToolScope } from "../../shared/tool-scope.ts";
import type { AdminActionRow } from "../admin-activity.ts";
import { personKey } from "../person-key.ts";
import { PERSON_SESSION_PREFIX, scopesOf, type PeopleStore, type Person } from "../people-store.ts";
import type { Allows, RequestAuth, ScopeFeatures } from "../request-auth.ts";
import type { SessionRecord } from "../sessions.ts";
import { holdsApiTool, narrowToolScope, parseApiToolId } from "./api-tools.ts";
import { createResolvedCache } from "./cache.ts";
import type { ItemKind, PermissionKey } from "./catalog.ts";
import type { DelegationRow } from "./delegation-store.ts";
import { DAY_MS, type DelegableKey } from "./delegations.ts";
import { personFacts, type ItemFacts, type PersonFacts } from "./facts.ts";
import { routeDecision, type RouteDecision } from "./gate.ts";
import { PLATFORM_GRANTS, platformRoute } from "./platform.ts";
import { holdsAll, holdsItem, itemKey, NO_GRANTS, resolve, resolveGrants, type Decision, type ItemRef, type Resolved } from "./resolve.ts";
import { routeAccess } from "./routes.ts";
import { ACCESS_TOOL_REFUSED, ACCESS_TOOL_UNPROVEN } from "./tool-words.ts";

/** S-3 and S-6: the walls a clinic person's permissions give them (host/visibility-host.ts departmentWalls). */
export interface PersonWalls {
  /** The departments bots.view covers: at `in` the ones they are in, at `headed` the ones they head. */
  departments: readonly string[];
  /** bots.view at `all`. */
  allDepartments: boolean;
  /** bots.view at `all` or `in`: General's bots (§B-3.3 item 7; `headed` never covers General). */
  general: boolean;
  /** A role's or their own allow on this bot (bots.view or bots.use). */
  allowed(botId: string): boolean;
  /** Their own untick of this bot (bots.view, or the whole key). */
  denied(botId: string): boolean;
  /** Their own untick of using this bot (bots.use, or the whole key): it stays listed, but is not theirs to use (S-3). */
  unusable(botId: string): boolean;
  /** The departments rooms.view covers. */
  roomDepartments: ReadonlySet<string> | "all";
  /** rooms.view covers General (`all` or `in`). */
  roomGeneral: boolean;
}

/** The agent platform's items a person can be unticked from (§B-3.7 item 6). */
export type PlatformItem = { kind: "knowledge-space" | "mapping-set" | "api-tool"; id: string };

/** An item as the editor lists it. */
export interface ListedItem { id: string; name: string; department: string }

/** A hand-over a person decides through, with both people for the audit row (SPEC-P6 D §3.8). */
export interface DelegationUse {
  id: string; key: DelegableKey;
  from: { id: string; email: string; name: string }; to: { id: string; email: string; name: string };
}

export interface AccessHost {
  /** request-auth's `access` hook. */
  routeAccess(session: SessionRecord, method: string, path: string, features: ScopeFeatures): RouteDecision;
  /** A handler's check: the person's permissions on a clinic person session, else `legacy()` (S-8, S-9). */
  allows: Allows;
  /** The same without scope `all` and without ownerAuthority's fixed set: what the person holds through the departments
   * they head, their own, or the item itself. A head's check (§B-3.7 item 3), never the admin path. */
  allowsBelowAll: Allows;
  /** S-3: a clinic person session's viewer: `all` only for an owner or admin who holds bots.view and rooms.view at `all`,
   * else `member`, whatever scopes the gate gave the request; null for every other credential (today's viewer). */
  viewerKind(auth: RequestAuth): "all" | "member" | null;
  /** The same for the clinic person with this address (a turn's principal); null when no person has it. */
  viewerKindOf(email: string): "all" | "member" | null;
  /** S-3: the walls of the clinic person with this address; null when no person has it (today's walls). */
  wallsOf(email: string): PersonWalls | null;
  /** S-5: a tool call for the person key a turn provably acts for (null: nobody proven, the Staff template with no
   * departments), or null to let it run. A platform account's key is refused every tool (P3 §3.1); any other key no clinic
   * person has keeps today's rule. `ownThread`: the turn is in the person's own conversation that their viewer shows
   * through the own-thread exception (bot-visibility.ts thread), which keeps a bot only the wall hides theirs to use
   * there; never one they were unticked from. */
  toolRefusal(asker: string | null, key: PermissionKey, item?: ItemRef, options?: { ownThread?: boolean }): string | null;
  /** §B-3.7 item 6: the clinic person with this address was unticked from the item (or does not hold clinic data at all,
   * for a mapping set or a task tool; a registered API tool they do not hold, SPEC-P34 P4 §3.2); its audience is the
   * authorizer's to ask. */
  itemRemoved(email: string, item: PlatformItem): boolean;
  /** The authorizer's `denied` (SPEC-P34 P4 §3.2): a person's untick (itemRemoved); for a registered API tool, also any
   * principal that is not a person, and a room's (S34-1: its answer is every reader's), which hold no item grant. */
  itemDenied(principal: { kind: string; email: string | null; room?: true }, item: PlatformItem): boolean;
  /** P4 §3.2: the turn's tool scope with the registered MCP servers and tools the person key it acts for does not hold
   * denied (null: nobody proven, the Staff template; the platform account holds none); a key no clinic person has, and
   * off a clinic, the scope as it was. The registry unreadable: refused (S-8). */
  turnToolScope(scope: ToolScope | undefined, asker: string | null, servers?: readonly string[]): { scope: ToolScope | undefined } | { refused: true };
  /** S34-2: a task tool was created through the agent platform; on a clinic that checks new API tools, it is registered. */
  apiToolCreated(tool: { id: string; name: string }): void;
  /** SPEC-P34 P4 §3.2: a clinic role the person with this address holds grants them this knowledge space or mapping set,
   * and they were not unticked from it; never through ownerAuthority's fixed set. The authorizer's `granted`. */
  itemGranted(email: string, item: { kind: "knowledge-space" | "mapping-set"; id: string }): boolean;
  /** S34-3: a mapping set whose connection's tier is finance or restricted, for the guard rails (GuardWorld.locked). */
  lockedItem(item: { kind: string; id: string }): boolean;
  /** SPEC-P34 P4 §3.2 R3, S34-5: what a row filter by department or clinic role reads of the active person with this
   * address: their departments, their clinic roles, and `owner` for ownerAuthority (admins are not exempt). Null for an
   * address no active clinic person has, the platform account's, and off a clinic. */
  rowScopeOf(email: string): { owner: boolean; departments: string[]; roles: string[] } | null;
  /** SPEC-P34 P4 §3.2: the API tool is checked by role on this active clinic (the registry unreadable: yes, S-8). */
  apiToolRegistered(id: string): boolean;
  /** People are accounts here and someone signs in: nothing else reads the permission tables (S-8). */
  active(): boolean;
  /** S-9: the people.id of a clinic person session; null for every other credential and the platform account. */
  personIdOf(auth: RequestAuth): string | null;
  /** S-7: a clinic person session made this routine; it is theirs from now on (its creator, never its last writer). */
  recordRoutineAuthor(auth: RequestAuth, routineId: string): void;
  /** S-7: the routine was deleted. */
  forgetRoutineAuthor(routineId: string): void;
  /** S-7: the person key of the routine's recorded creator, for bot-access-gate's routineWriter; none off a clinic. */
  routineAuthorKey(routineId: string): string | undefined;
  /** The editor's (routes/access.ts): the person's facts now and what they hold; `resolved` is null when the permission
   * tables cannot be read and they have no ownerAuthority (S-8). */
  held(person: Person): { facts: PersonFacts; resolved: Resolved | null };
  /** resolve() with the item facts this host reads (a bot's department, the person's VisibleSet). */
  check(resolved: Resolved, key: PermissionKey, item?: ItemRef): Decision;
  /** The items this person sees, per kind, for the editor's rows and G6d: the bots their VisibleSet shows (every bot for
   * null, loopback), and every platform item, whose audience is the Access Map's, with the registered MCP API tools. */
  itemsOf(facts: PersonFacts | null): Partial<Record<ItemKind, ListedItem[]>>;
  /** SPEC-P6 D1, D2: the hand-over that lets this active clinic person session use `key` (on `item`) now: in its window,
   * not revoked, from an active clinic person who holds it on that item by their own permissions now. Null for every other
   * credential and for the platform account. Asked only after the person's own check said no. */
  delegatedTo(auth: RequestAuth, key: DelegableKey, item?: ItemRef): DelegationUse | null;
  /** For lists: the delegator holds the key by their own permissions now (D2). */
  delegatorHolds(delegatorId: string, key: DelegableKey): boolean;
}

export function createAccessHost(deps: {
  people: Pick<PeopleStore, "owner" | "permissions" | "onChange" | "byEmail" | "get">;
  /** People are accounts here and someone signs in (host/clinic-principal.ts `active`). */
  active(): boolean;
  /** host/people-host.ts personOf: the session's row. */
  personOf(session: SessionRecord): Person | undefined;
  /** host/people-host.ts personOfKey: the row whose person key this is. */
  personOfKey?(key: string): Person | undefined;
  /** The key was a platform account's since the server started, its row there or removed. */
  platformKey?(key: string): boolean;
  /** The departments the address heads and is in (team-roles.json). */
  departments(email: string): { heads: string[]; departments: string[] };
  /** What an item check reads about the item (facts.ts ItemFacts); an item it does not answer fails closed. */
  items?: ItemFacts;
  /** S-8's tripwire: a test server throws on a person's request no entry declares, rather than answer it by the default. */
  tripwire?: boolean;
  /** Every bot, with its department ('' is General). */
  bots?(): readonly ListedItem[];
  /** The agent platform's knowledge spaces, mapping sets and task tools (§B-3.7 item 6): a person's untick of one is kept here. */
  platformItems?(): Partial<Record<PlatformItem["kind"], ListedItem[]>>;
  /** S34-3: a mapping set whose connection's tier is finance or restricted. */
  lockedSet?(id: string): boolean;
  /** Each config save, with config.json just before and after it: a custom MCP server added there is registered (S34-2). */
  onConfigSaved?(listener: (before?: unknown, after?: unknown) => void): void;
  /** clinic.access.checkNewApiTools (true when unset, S34-2). */
  checkNewApiTools?(): boolean;
  /** An admin-activity row the system writes (an automatic registration), actor `system`. */
  record?(row: Omit<AdminActionRow, "at" | "actor">): void;
  now?: () => number;
}): AccessHost {
  const { people } = deps;
  const now = deps.now ?? Date.now;
  const cache = createResolvedCache();
  people.onChange(() => cache.clear());

  /** S-9: a clinic person session's row whose role is owner, admin or staff, never a script token's or a move-in's; and
   * only while the session carries its role's scopes, so a narrower session is never widened. */
  const personOf = (session: SessionRecord): Person | null => {
    if (!deps.active() || session.token || session.moveIn) return null;
    const person = deps.personOf(session);
    if (!person || person.role === "platform") return null;
    const own = scopesOf(person.role);
    return session.scopes.length === own.length && own.every((scope) => session.scopes.includes(scope)) ? person : null;
  };
  /** P3 §3.1: a support sign-in's own session (a password sign-in's, no script token, no move-in, exactly the client
   * scope) whose row is the platform account's; null for every other (S34-7: an email or OAuth one included). */
  const platformOf = (session: SessionRecord): Person | null => {
    if (!deps.active() || session.token || session.moveIn || !session.userId?.startsWith(PERSON_SESSION_PREFIX)) return null;
    const person = deps.personOf(session);
    return person?.role === "platform" && session.scopes.length === 1 && session.scopes[0] === "client" ? person : null;
  };
  /** Rebuilt when the person's facts moved since (team-roles.json changes without a people.db commit). */
  const resolvedOf = (facts: PersonFacts): Resolved => {
    const build = () => resolveGrants(facts, people.permissions);
    const resolved = cache.of(facts.id, build);
    if (JSON.stringify(resolved.facts) === JSON.stringify(facts)) return resolved;
    cache.clear();
    return cache.of(facts.id, build);
  };

  /** The person's facts now, and what they hold: null when the permission tables cannot be read (S-8). */
  const heldBy = (person: Person): { facts: PersonFacts; resolved: Resolved | null } => {
    const live = { ownerSet: people.owner() !== null, ...deps.departments(person.email) };
    let facts = personFacts(person, { ...live, clinicRoles: [] });
    let resolved: Resolved | null = null;
    try {
      facts = personFacts(person, { ...live, clinicRoles: people.permissions.rolesOf(person.id) });
      resolved = resolvedOf(facts);
    } catch (error) {
      console.error(JSON.stringify({ event: "access_unavailable", error: error instanceof Error ? error.message.slice(0, 200) : "unknown" }));
    }
    return { facts, resolved };
  };
  /** The registered API tool ids; unreadable, null (S-8). */
  const registered = (): string[] | null => {
    try {
      return people.permissions.apiTools().map(({ id }) => id);
    } catch (error) {
      console.error(JSON.stringify({ event: "access_unavailable", error: error instanceof Error ? error.message.slice(0, 200) : "unknown" }));
      return null;
    }
  };
  const registeredTool = (item: PlatformItem) => item.kind === "api-tool" && (registered()?.includes(item.id) ?? true);
  /** S34-2: on a clinic that checks new API tools, the system registers one not registered yet. */
  const autoRegister = (id: string, name: string) => {
    if (!deps.active() || deps.checkNewApiTools?.() === false || !parseApiToolId(id)) return;
    try {
      if (people.permissions.apiTools().some((tool) => tool.id === id)) return;
      people.permissions.write(people.permissions.generation(), { kind: "apiTool.set", id, name: name.trim().slice(0, 100) || id }, "system");
      deps.record?.({ category: "people", action: "api-tool.register", target: { kind: "api-tool", id, name }, changed: ["auto"] });
    } catch (error) {
      console.error(JSON.stringify({ event: "api_tool_unregistered", id, error: error instanceof Error ? error.message.slice(0, 200) : "unknown" }));
    }
  };
  const serversIn = (config: unknown): string[] => {
    const servers = (config as { mcpServers?: unknown } | undefined)?.mcpServers;
    return servers && typeof servers === "object" && !Array.isArray(servers) ? Object.keys(servers) : [];
  };
  deps.onConfigSaved?.((before, after) => {
    const kept = new Set(serversIn(before));
    for (const server of serversIn(after)) if (!kept.has(server)) autoRegister(`mcp:${server}`, server);
  });

  const personOfAuth = (auth: RequestAuth) => (auth.kind === "session" ? personOf(auth.session) : null);
  /** What the person holds; with the tables unreadable, ownerAuthority's fixed set, anyone else nothing (S-8). */
  const heldOf = (person: Person): Resolved | null => {
    const { facts, resolved } = heldBy(person);
    return resolved ?? (facts.ownerAuthority ? resolveGrants(facts, NO_GRANTS) : null);
  };
  /** D2: the delegator is an active clinic person who holds the key (on the item) by their own permissions now (D3). */
  const delegator = (id: string, key: DelegableKey, item?: ItemRef): Person | null => {
    const from = people.get(id);
    if (!from || from.role === "platform" || from.status !== "active") return null;
    const held = heldOf(from);
    return held && resolve(held, key, item, deps.items).allowed ? from : null;
  };
  /** D1, D2, S6-9: the first hand-over in effect now for this active person whose delegator holds the key on the item. None
   * while the person's own row unticks the key (on the item): a hand-over never undoes an untick, the owner's on an admin
   * (decision 5). */
  const delegationOf = (person: Person, key: DelegableKey, item?: ItemRef): DelegationUse | null => {
    if (person.status !== "active") return null;
    const own = heldOf(person);
    if (!own || resolve(own, key, item, deps.items).reason === "removed") return null;
    let rows: DelegationRow[];
    try {
      rows = people.permissions.delegations.inEffect(person.id, key, now());
    } catch (error) {
      console.error(JSON.stringify({ event: "access_unavailable", error: error instanceof Error ? error.message.slice(0, 200) : "unknown" }));
      return null;
    }
    for (const row of rows) {
      const from = delegator(row.delegatorId, key, item);
      if (from) return { id: row.id, key, from: { id: from.id, email: from.email, name: from.name }, to: { id: person.id, email: person.email, name: person.name } };
    }
    return null;
  };
  /** D §3.9: one timer to the next window edge (at most a day away), re-armed on every people change; at the edge people's
   * listeners hear of it, so open apps reread. It decides nothing: delegationOf reads the time itself. */
  let edgeTimer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    clearTimeout(edgeTimer);
    edgeTimer = undefined;
    let edge: number | null;
    try {
      edge = people.permissions.delegations.nextEdge(now());
    } catch (error) {
      console.error(JSON.stringify({ event: "access_unavailable", error: error instanceof Error ? error.message.slice(0, 200) : "unknown" }));
      return;
    }
    if (edge === null) return;
    const at = edge;
    edgeTimer = setTimeout(() => (now() >= at ? people.permissions.delegations.edgePassed() : arm()), Math.min(at - now(), DAY_MS));
    edgeTimer.unref();
  };
  people.onChange(arm);
  arm();
  /** The active clinic's person with this address, never the platform account (S-9). */
  const personByEmail = (email: string) => {
    const person = deps.active() ? people.byEmail(email) : undefined;
    return person && person.role !== "platform" ? person : null;
  };
  const itemRemoved = (email: string, item: PlatformItem): boolean => {
    const person = personByEmail(email);
    if (!person) return false;
    const held = heldOf(person);
    if (!held) return true;
    if (registeredTool(item)) return !holdsApiTool(held, item.id);
    // Staff hold no knowledge.* by seed and use their bots' spaces through the spaces' audiences (S-5): only an untick.
    const key = item.kind === "knowledge-space" ? "knowledge.use" : "clinic-data.use";
    // Holding clinic data at all is a scope of the key; an item allow (a clinic role's mapping set) opens that item only.
    return resolve(held, key, item, deps.items).reason === "removed" ||
      (key === "clinic-data.use" && (held.fixed !== null ? held.fixed === "nobody" : (held.scopes.get(key)?.size ?? 0) === 0 && held.items.get(key)?.has(itemKey(item)) !== true));
  };
  const kindOf = (held: Resolved | null): "all" | "member" => held !== null && (held.facts.appRole === "owner" || held.facts.appRole === "admin") &&
    holdsAll(held, "bots.view") && holdsAll(held, "rooms.view") ? "all" : "member";
  /** The departments a key covers: every one at `all`, else the ones `in` and `headed` name; General at `all` or `in`. */
  const covered = (held: Resolved | null, key: PermissionKey) => {
    if (!held || !resolve(held, key).allowed) return { all: false, general: false, departments: [] as string[] };
    if (holdsAll(held, key)) return { all: true, general: true, departments: [] as string[] };
    const scopes = held.scopes.get(key);
    return { all: false, general: scopes?.has("in") === true,
      departments: [...new Set([...(scopes?.has("in") ? held.facts.departments : []), ...(scopes?.has("headed") ? held.facts.heads : [])])] };
  };
  const wallsOf = (held: Resolved | null): PersonWalls => {
    const bots = covered(held, "bots.view"), rooms = covered(held, "rooms.view");
    const bot = (id: string) => ({ kind: "bot" as const, id });
    return {
      departments: bots.departments, allDepartments: bots.all, general: bots.general,
      allowed: (id) => held !== null && (holdsItem(held, "bots.view", bot(id)) || holdsItem(held, "bots.use", bot(id))),
      denied: (id) => held !== null && resolve(held, "bots.view", bot(id)).reason === "removed",
      unusable: (id) => held !== null && resolve(held, "bots.use", bot(id)).reason === "removed",
      roomDepartments: rooms.all ? "all" : new Set(rooms.departments), roomGeneral: rooms.general,
    };
  };

  return {
    routeAccess(session, method, path, features) {
      if (platformOf(session)) {
        const route = platformRoute(method, path);
        return route ? { kind: "allow", scopes: route.admin ? ["admin", "client"] : ["client"] } : { kind: "refuse", status: 403, code: "permission_denied" };
      }
      const person = personOf(session);
      if (!person) return { kind: "legacy" };
      if (deps.tripwire && !routeAccess(method, path, features)) {
        throw new Error(`no ROUTE_ACCESS entry for ${method} ${path}: declare it in server/permissions/routes.ts`);
      }
      const { facts, resolved } = heldBy(person);
      const decision = routeDecision(facts, resolved, method, path, features);
      if (decision.kind !== "refuse" || decision.status !== 403) return decision;
      // D4: a hand-over opens only the routes that declare it, with the person's own scopes, never the admin scope.
      const entry = routeAccess(method, path, features);
      return entry?.client && entry.delegated && delegationOf(person, entry.delegated) ? { kind: "allow", scopes: scopesOf(person.role) } : decision;
    },
    allows(auth, key, item, legacy) {
      // Items are not weighed: PLATFORM_ROUTES already limit what support reaches.
      if (auth.kind === "session" && platformOf(auth.session)) return PLATFORM_GRANTS.includes(key);
      const person = personOfAuth(auth);
      if (!person) return legacy();
      const held = heldOf(person);
      if (!held) return false;
      return item ? resolve(held, key, item, deps.items).allowed : holdsAll(held, key);
    },
    allowsBelowAll(auth, key, item, legacy) {
      const person = personOfAuth(auth);
      if (!person) return legacy();
      const { facts, resolved } = heldBy(person);
      // ownerAuthority holds every key at `all`; below it, the seeds of their app role (the owner is not editable, R5).
      const held = facts.ownerAuthority ? resolveGrants({ ...facts, ownerAuthority: false }, NO_GRANTS) : resolved;
      if (!held) return false;
      const scopes = new Map(held.scopes).set(key, new Set([...(held.scopes.get(key) ?? [])].filter((scope) => scope !== "all")));
      return resolve({ ...held, scopes }, key, item, deps.items).allowed;
    },
    viewerKind(auth) {
      const person = personOfAuth(auth);
      return person ? kindOf(heldOf(person)) : null;
    },
    viewerKindOf(email) {
      const person = personByEmail(email);
      return person ? kindOf(heldOf(person)) : null;
    },
    wallsOf(email) {
      const person = personByEmail(email);
      return person ? wallsOf(heldOf(person)) : null;
    },
    toolRefusal(asker, key, item, options) {
      if (!deps.active()) return null;
      if (asker === null) {
        let held: Resolved | null = null;
        try { held = cache.unproven(() => resolveGrants(null, people.permissions)); } catch { /* unreadable: refused (S-8) */ }
        return held && resolve(held, key, item, deps.items).allowed ? null : ACCESS_TOOL_UNPROVEN;
      }
      const person = deps.personOfKey?.(asker);
      if (person?.role === "platform" || (!person && deps.platformKey?.(asker))) return ACCESS_TOOL_REFUSED;
      if (!person) return null;
      const held = heldOf(person);
      const decision = held ? resolve(held, key, item, deps.items) : null;
      const ownWork = options?.ownThread === true && decision?.reason === "not_shared" && item?.kind === "bot" &&
        resolve(held!, "bots.view", item).reason !== "removed";
      return decision?.allowed || ownWork ? null : ACCESS_TOOL_REFUSED;
    },
    itemRemoved,
    itemDenied(principal, item) {
      const person = principal.kind === "person" && principal.email !== null;
      if ((person && principal.room !== true) || !deps.active() || !registeredTool(item)) return person && itemRemoved(principal.email!, item);
      return true;
    },
    turnToolScope(scope, asker, servers) {
      if (!deps.active()) return { scope };
      // Nobody proven (a room, a routine, a webhook) holds no registered tool, as itemDenied answers (S34-1, S-5).
      let held: Resolved | null = null;
      if (asker !== null) {
        const person = deps.personOfKey?.(asker);
        if (!person && !deps.platformKey?.(asker)) return { scope };
        if (person && person.role !== "platform") held = heldOf(person);
      }
      const ids = registered();
      if (ids === null) return { refused: true };
      const inServers = (id: string) => { const ref = parseApiToolId(id); return !servers || (ref !== null && ref.kind !== "task" && servers.includes(ref.server)); };
      return narrowToolScope(scope, ids.filter(inServers), (id) => held !== null && holdsApiTool(held, id));
    },
    apiToolCreated: (tool) => autoRegister(tool.id, tool.name),
    itemGranted(email, item) {
      const person = personByEmail(email);
      const held = person ? heldOf(person) : null;
      // Only a clinic role's row puts a knowledge space or mapping set in `items` (store.ts), so no person allow widens here.
      const key = item.kind === "knowledge-space" ? "knowledge.use" : "clinic-data.use";
      return held !== null && held.fixed === null && resolve(held, key, item, deps.items).allowed && held.items.get(key)?.has(itemKey(item)) === true;
    },
    lockedItem: (item) => item.kind === "mapping-set" && deps.lockedSet?.(item.id) === true,
    apiToolRegistered: (id) => deps.active() && (registered()?.includes(id) ?? true),
    rowScopeOf(email) {
      const person = personByEmail(email);
      if (person?.status !== "active") return null;
      const { facts } = heldBy(person);
      return { owner: facts.ownerAuthority, departments: [...facts.departments], roles: [...facts.clinicRoles] };
    },
    active: deps.active,
    personIdOf: (auth) => personOfAuth(auth)?.id ?? null,
    recordRoutineAuthor(auth, routineId) {
      const person = personOfAuth(auth);
      if (person) people.permissions.recordRoutineAuthor(routineId, person.id);
    },
    forgetRoutineAuthor: (routineId) => people.permissions.forgetRoutineAuthor(routineId),
    held(person) {
      const { facts, resolved } = heldBy(person);
      return { facts, resolved: resolved ?? (facts.ownerAuthority ? resolveGrants(facts, NO_GRANTS) : null) };
    },
    check: (resolved, key, item) => resolve(resolved, key, item, deps.items),
    itemsOf: (facts) => {
      const platform = deps.platformItems?.() ?? {};
      // A registered MCP server or tool, under its stored name, beside the task tools (SPEC-P34 P4 §3.2 apiToolItems).
      let mcp: ListedItem[] = [];
      try { mcp = people.permissions.apiTools().filter(({ id }) => id.startsWith("mcp:")).map(({ id, name }) => ({ id, name, department: "" })); } catch { /* unreadable: none listed */ }
      return { ...platform, ...(mcp.length ? { "api-tool": [...(platform["api-tool"] ?? []), ...mcp] } : {}),
        bot: (deps.bots?.() ?? []).filter((bot) => facts === null || deps.items?.bot?.(bot.id, facts)?.visible === true) };
    },
    delegatedTo(auth, key, item) {
      const person = personOfAuth(auth);
      return person ? delegationOf(person, key, item) : null;
    },
    delegatorHolds: (delegatorId, key) => delegator(delegatorId, key) !== null,
    routineAuthorKey(routineId) {
      const author = deps.active() ? people.permissions.routineAuthor(routineId) : undefined;
      const person = author === undefined ? undefined : people.get(author);
      return person ? personKey({ id: "", email: person.email }) : undefined;
    },
  };
}
