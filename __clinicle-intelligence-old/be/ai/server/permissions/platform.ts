// Clinicle support's fixed role (docs/features/roles-and-access/SPEC-P34.md P3 §3.1, decision 12): what the platform
// account holds and the only routes its session reaches (default deny: a route not listed here is refused before any
// handler runs, host/people-host.ts platformRefusal). Pure; never stored, never edited, never granted.
import type { PermissionKey, Scope } from "./catalog.ts";
import type { PersonFacts } from "./facts.ts";
import type { Resolved } from "./resolve.ts";

/** System behaviour only: no conversation, file, Knowledge Base, clinic data or export key. */
export const PLATFORM_GRANTS: readonly PermissionKey[] = [
  "bots.view",            // the roster: names, departments, engines
  "people.view",          // the clinic's people and their departments
  "access.view",          // roles and a person's effective access, read-only
  "access-map.view",      // the Access Map's effective-access view (decision 12)
  "activity.view",        // support's own activity view and the redacted traces
  "settings-ai.view",     // engines and their state
  "settings-ai.edit",     // a bot's engine and model only
  "settings-server.view", // version, health, update status
  "settings-server.edit", // running the server update
];

/** The id of the role shown in the Roles view (permissions/views.ts). */
export const PLATFORM_ROLE_ID = "platform";

export interface PlatformRoute {
  id: string;
  methods: readonly string[];
  path: RegExp;
  need: PermissionKey | "self";
  /** Runs with ["admin", "client"]; else ["client"]. */
  admin?: true;
  /** A polled read the support log does not write (support-log.ts); every other request is written before it runs. */
  log?: false;
  /** The support log keeps the reason the handler accepted. */
  reason?: true;
  /** What the support log names: the bot or person in the path, else the body's `personId`. */
  target?: "bot" | "person";
}

/** In this order; the only way in. */
export const PLATFORM_ROUTES: readonly PlatformRoute[] = [
  { id: "session.view", methods: ["GET"], path: /^\/api\/auth\/session$/, need: "self", log: false },
  { id: "sign-out", methods: ["POST"], path: /^\/api\/auth\/logout$/, need: "self" },
  { id: "health.view", methods: ["GET"], path: /^\/api\/health$/, need: "self", log: false },
  { id: "edition.view", methods: ["GET"], path: /^\/api\/edition$/, need: "self", log: false },
  { id: "brand.view", methods: ["GET"], path: /^\/api\/brand$/, need: "self", log: false },
  { id: "own-password", methods: ["POST"], path: /^\/api\/me\/password$/, need: "self" },
  // The handler lets the owner and Clinicle support through (licensing/host.ts).
  { id: "licensing.access", methods: ["GET"], path: /^\/api\/licensing\/access$/, need: "self", log: false },
  { id: "licensing.view", methods: ["GET"], path: /^\/api\/licensing(?:\/(?:history|audit))?$/, need: "self" },
  { id: "licensing.change", methods: ["POST"], path: /^\/api\/licensing\/(?:request|preview|import)$/, need: "self" },
  { id: "overview.view", methods: ["GET"], path: /^\/api\/platform\/overview$/, need: "settings-server.view" },
  // The Health tab (platform-health.ts): read when opened and on Refresh only, so each one is logged.
  { id: "monitoring.view", methods: ["GET"], path: /^\/api\/platform\/health$/, need: "settings-server.view" },
  { id: "audit.view", methods: ["GET"], path: /^\/api\/platform\/audit$/, need: "activity.view" },
  // Platform-only powers: the handler answers a platform session only (routes/platform.ts).
  { id: "owner.assign", methods: ["POST"], path: /^\/api\/platform\/owner$/, need: "self", reason: true, target: "person" },
  { id: "password.reset", methods: ["POST"], path: /^\/api\/platform\/people\/u_[\w-]{16}\/password-reset$/, need: "self", reason: true, target: "person" },
  // The update routes weigh the admin scope (routes/update-check.ts mayUpdateServer).
  { id: "updates.check", methods: ["GET"], path: /^\/api\/updates\/check$/, need: "settings-server.view", admin: true },
  { id: "updates.view", methods: ["GET"], path: /^\/api\/updates\/server$/, need: "settings-server.view", admin: true },
  { id: "updates.run", methods: ["POST"], path: /^\/api\/updates\/server$/, need: "settings-server.edit", admin: true },
  // Projections built field by field (routes/platform.ts): no conversation, soul, prompt or setting value.
  { id: "engines.view", methods: ["GET"], path: /^\/api\/platform\/engines$/, need: "settings-ai.view" },
  { id: "bots.view", methods: ["GET"], path: /^\/api\/platform\/bots$/, need: "bots.view" },
  { id: "bots.model", methods: ["PATCH"], path: /^\/api\/platform\/bots\/[\w-]+\/model$/, need: "settings-ai.edit", target: "bot" },
  { id: "people.view", methods: ["GET"], path: /^\/api\/platform\/people$/, need: "people.view" },
  // Read-only: support's editor holds access.view and no access.edit (routes/access.ts editorOf).
  { id: "access.catalog", methods: ["GET"], path: /^\/api\/access\/catalog$/, need: "self" },
  { id: "access.roles", methods: ["GET"], path: /^\/api\/access\/roles(?:\/(?:r_[\w-]{16}|owner|admin|head|staff|platform))?$/, need: "access.view" },
  { id: "access.person", methods: ["GET"], path: /^\/api\/access\/people\/u_[\w-]{16}$/, need: "access.view", target: "person" },
  { id: "access-map.view", methods: ["GET"], path: /^\/api\/agent-platform\/access-map$/, need: "access-map.view", admin: true },
  // Without titles, details, errors or reasons (usage-trace/service.ts support mode).
  { id: "traces.list", methods: ["GET"], path: /^\/api\/usage\/traces$/, need: "activity.view", admin: true },
  { id: "traces.detail", methods: ["GET"], path: /^\/api\/usage\/traces\/[^/]{1,600}$/, need: "activity.view", admin: true },
];

/** What the platform role holds, never read from stored rows: each PLATFORM_GRANTS key at `all`, nothing else. */
export function platformResolved(facts: PersonFacts): Resolved {
  const all: ReadonlySet<Scope> = new Set(["all"]);
  return { facts, fixed: null, scopes: new Map(PLATFORM_GRANTS.map((key) => [key, all])), items: new Map(), denied: new Map() };
}

/** The entry serving this request; null for everything support may not reach. */
export function platformRoute(method: string, path: string): PlatformRoute | null {
  const upper = method.toUpperCase();
  return PLATFORM_ROUTES.find((route) => route.methods.includes(upper) && route.path.test(path)) ?? null;
}
