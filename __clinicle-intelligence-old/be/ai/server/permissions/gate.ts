// The gate for a clinic person session, pure (docs/features/roles-and-access/SPEC.md §B-3.6): from what the person
// holds and the route's declaration, the scopes the handlers will read, or the refusal. Only scope `all` ever elevates;
// elevation never changes the viewer, ownerAuthority or Principal.admin. Every other credential keeps today's path.
import { scopesOf } from "../people-store.ts";
import type { ScopeFeatures } from "../request-auth.ts";
import type { Scope as SessionScope } from "../sessions.ts";
import { DEFAULT_ROUTE_PERMISSION, type PermissionKey } from "./catalog.ts";
import type { PersonFacts } from "./facts.ts";
import { holdsAll, NO_GRANTS, resolve, resolveGrants, type Resolved } from "./resolve.ts";
import { ROUTE_ACCESS, routeAccess, type RouteAccess } from "./routes.ts";

export type RouteDecision =
  /** Not a person session on an active clinic: request-auth's scope check, as today. */
  | { kind: "legacy" }
  | { kind: "allow"; scopes: readonly SessionScope[] }
  | { kind: "refuse"; status: 403 | 503; code: "permission_denied" | "access_unavailable"; key?: PermissionKey };

const LEGACY: RouteDecision = { kind: "legacy" };
const ELEVATED: readonly SessionScope[] = ["admin", "client"];
const CLIENT: readonly SessionScope[] = ["client"];
const DEFAULT_ENTRY: Pick<RouteAccess, "need" | "client" | "full" | "content"> = { need: DEFAULT_ROUTE_PERMISSION };

/** `facts` is null for every credential that is not a clinic person session (S-9); `resolved` is null when the permission
 * tables cannot be read (S-8). */
export function routeDecision(facts: PersonFacts | null, resolved: Resolved | null, method: string, path: string, features: ScopeFeatures,
  routes: readonly RouteAccess[] = ROUTE_ACCESS): RouteDecision {
  if (!facts) return LEGACY;
  // ownerAuthority takes the fixed owner set without reading the tables.
  const held = resolved ?? (facts.ownerAuthority ? resolveGrants(facts, NO_GRANTS) : null);
  if (!held) return { kind: "refuse", status: 503, code: "access_unavailable" };
  const entry = routeAccess(method, path, features, routes) ?? DEFAULT_ENTRY;
  const allow = (scopes: readonly SessionScope[]): RouteDecision => ({ kind: "allow", scopes });
  const refuse = (key: PermissionKey): RouteDecision => ({ kind: "refuse", status: 403, code: "permission_denied", key });
  // A person session carries its role's scopes (people-store.ts scopesOf): one with more is dead.
  const own = scopesOf(facts.appRole);
  if (entry.need === "self") return allow(own);
  if (entry.client) {
    if (!resolve(held, entry.need).allowed) return refuse(entry.need);
    return allow(entry.full ? (holdsAll(held, entry.full) ? ELEVATED : CLIENT) : own);
  }
  // S-4: a conversation-content route runs with the session's own scopes, whatever is held.
  return holdsAll(held, entry.need) ? allow(entry.content ? own : ELEVATED) : refuse(entry.need);
}
