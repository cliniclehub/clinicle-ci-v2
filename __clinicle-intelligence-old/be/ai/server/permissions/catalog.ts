// The permission catalog (docs/features/roles-and-access/SPEC.md §A-3.1): every area of the app, the actions it has,
// the scopes a grant of it may carry and the items it may be granted on. It lists what the code can check, so it is code;
// who holds what is data (seed.ts, then the store). Keys are `${area}.${action}` and permanent: a key is never renamed or
// reused, and a retired one moves to RETIRED_PERMISSION_KEYS (§D-3.1 R4). The words are the language packs'
// (`permissions.area.<id>`, `permissions.action.<action>`, `permissions.scope.<scope>`, `permissions.group.<group>`,
// `permissions.help.<key>`). No key reads another person's private conversation (S-1): that rule is fixed, outside the
// catalog.
export const ACTIONS = ["view", "create", "edit", "delete", "export", "print", "approve", "use"] as const;
export type Action = (typeof ACTIONS)[number];

/** `all` everywhere; `in` General and the departments the person is a member of; `headed` the departments they manage,
 * never General, a Chief or someone's own bot; `own` what they authored. In the order the editor shows them. */
export const SCOPES = ["all", "in", "headed", "own"] as const;
export type Scope = (typeof SCOPES)[number];

/** What a grant may name one of. Knowledge spaces and mapping sets keep their audiences; only a personal untick of one
 * is a grant (B G9). */
export const ITEM_KINDS = ["bot", "knowledge-space", "mapping-set", "api-tool"] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];

export const GROUPS = ["bots", "knowledge", "clinic-data", "automation", "people", "reports", "settings", "owner"] as const;
export type GroupId = (typeof GROUPS)[number];

interface AreaShape {
  id: string;
  group: GroupId;
  actions: readonly Action[];
  /** Empty for the owner-only areas, which are never granted. */
  scopes: readonly Scope[];
  items?: Partial<Record<Action, readonly ItemKind[]>>;
  /** Held only with ownerAuthority (the owner, or an admin while no owner is set); never stored. */
  ownerOnly?: true;
  /** S-2: the holder could take over an account or run code on the server, so only Admin and people whose app role is
   * admin hold it; `true` for every action of the area. */
  adminsOnly?: true | readonly Action[];
}

const ALL = ["all"] as const;

const AREA_TABLE = [
  { id: "bots", group: "bots", actions: ["view", "create", "edit", "delete", "approve", "use"], scopes: ["all", "in", "headed"],
    items: { view: ["bot"], edit: ["bot"], approve: ["bot"], use: ["bot"] } },
  { id: "bot-tools", group: "bots", actions: ["view", "edit", "approve"], scopes: ["all", "headed"],
    items: { view: ["bot"], edit: ["bot"], approve: ["bot"] }, adminsOnly: true },
  { id: "conversations", group: "bots", actions: ["edit", "delete", "export"], scopes: ["own"] },
  { id: "rooms", group: "bots", actions: ["view", "create", "edit", "delete", "use"], scopes: ["all", "in"] },
  { id: "knowledge", group: "knowledge", actions: ["view", "create", "edit", "delete", "use"], scopes: ["all", "headed"],
    items: { view: ["bot", "knowledge-space"], use: ["bot", "knowledge-space"] } },
  // Never elevates a request (S-4): a file is reachable only in a conversation the person can read.
  { id: "documents", group: "knowledge", actions: ["view", "create", "delete", "export"], scopes: ["all", "in", "own"] },
  { id: "clinic-data", group: "clinic-data", actions: ["view", "edit", "export", "use"], scopes: ["all", "in"],
    items: { use: ["mapping-set", "api-tool"] } },
  { id: "data-sources", group: "clinic-data", actions: ["view", "create", "edit", "delete", "approve"], scopes: ALL, adminsOnly: true },
  { id: "routines", group: "automation", actions: ["view", "create", "edit", "delete", "use"], scopes: ["all", "in", "headed", "own"] },
  { id: "webhooks", group: "automation", actions: ["view", "create", "edit", "delete"], scopes: ["all", "in"] },
  // `edit` includes the password reset, which hands over the account (S-2, until A3).
  { id: "people", group: "people", actions: ["view", "create", "edit"], scopes: ["all", "headed"], adminsOnly: ["edit"] },
  { id: "departments", group: "people", actions: ["view", "create", "edit", "delete", "approve"], scopes: ["all", "headed"] },
  { id: "access", group: "people", actions: ["view", "create", "edit", "delete"], scopes: ALL },
  { id: "access-map", group: "people", actions: ["view", "edit"], scopes: ALL, adminsOnly: true },
  { id: "activity", group: "reports", actions: ["view", "export"], scopes: ALL },
  { id: "settings-ai", group: "settings", actions: ["view", "edit"], scopes: ALL, adminsOnly: true },
  { id: "settings-bots", group: "settings", actions: ["view", "edit"], scopes: ALL, adminsOnly: true },
  { id: "settings-desktops", group: "settings", actions: ["view", "edit"], scopes: ALL, adminsOnly: true },
  { id: "settings-connections", group: "settings", actions: ["view", "edit"], scopes: ALL, adminsOnly: true },
  { id: "settings-devices", group: "settings", actions: ["view", "create", "delete"], scopes: ALL, adminsOnly: ["create", "delete"] },
  { id: "settings-server", group: "settings", actions: ["view", "edit"], scopes: ALL, adminsOnly: true },
  { id: "settings-data", group: "settings", actions: ["view", "edit"], scopes: ALL, adminsOnly: true },
  { id: "settings-builder", group: "settings", actions: ["view", "edit", "approve"], scopes: ALL, adminsOnly: true },
  { id: "owner-backups", group: "owner", actions: ["view", "create", "edit", "delete", "export"], scopes: [], ownerOnly: true },
  // No route yet: the owner's in-app hosted AI switch comes after A10.
  { id: "owner-hosted-ai", group: "owner", actions: ["view", "edit"], scopes: [], ownerOnly: true },
  { id: "owner-clinic-rules", group: "owner", actions: ["view", "edit"], scopes: [], ownerOnly: true },
  { id: "owner-ownership", group: "owner", actions: ["view", "edit"], scopes: [], ownerOnly: true },
  { id: "owner-support-log", group: "owner", actions: ["view"], scopes: [], ownerOnly: true },
] as const satisfies readonly AreaShape[];

export type AreaId = (typeof AREA_TABLE)[number]["id"];
export interface AreaDef extends AreaShape { id: AreaId }

type KeysOf<Area> = Area extends { id: infer Id extends string; actions: readonly (infer Act extends string)[] } ? `${Id}.${Act}` : never;

/** What a route no rule declares needs: today's "admin" default. Held by Admin (and ownerAuthority), fixed: never shown,
 * granted or removed. */
export const DEFAULT_ROUTE_PERMISSION = "system.unlisted";

export type PermissionKey = KeysOf<(typeof AREA_TABLE)[number]> | typeof DEFAULT_ROUTE_PERMISSION;

export interface PermissionDef {
  key: PermissionKey;
  area: AreaId | "system";
  action: Action | "unlisted";
  scopes: readonly Scope[];
  items?: readonly ItemKind[];
  ownerOnly?: true;
  adminsOnly?: true;
  hidden?: true;
}

/** The editor's rows, in display order. */
export const AREAS: readonly AreaDef[] = AREA_TABLE;

function defOf(area: AreaDef, action: Action): PermissionDef {
  const items = area.items?.[action];
  const adminsOnly = area.adminsOnly === true || (Array.isArray(area.adminsOnly) && area.adminsOnly.includes(action));
  return {
    key: `${area.id}.${action}` as PermissionKey, area: area.id, action, scopes: area.scopes,
    ...(items ? { items } : {}), ...(area.ownerOnly ? { ownerOnly: true as const } : {}), ...(adminsOnly ? { adminsOnly: true as const } : {}),
  };
}

export const PERMISSIONS: ReadonlyMap<PermissionKey, PermissionDef> = new Map([
  ...AREAS.flatMap((area) => area.actions.map((action) => defOf(area, action))),
  { key: DEFAULT_ROUTE_PERMISSION, area: "system", action: "unlisted", scopes: ALL, hidden: true } satisfies PermissionDef,
].map((def) => [def.key, def]));

/** Keys taken out of the catalog; stored rows naming one are ignored and never written. Empty in Phase 0. */
export const RETIRED_PERMISSION_KEYS: ReadonlySet<string> = new Set();

/** The key's definition; null for a key the catalog does not have (unknown or retired). */
export function permission(key: string): PermissionDef | null {
  return PERMISSIONS.get(key as PermissionKey) ?? null;
}
