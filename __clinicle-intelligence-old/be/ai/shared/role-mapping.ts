// The role mapping file (docs/features/roles-and-access/SPEC-P34.md P4 §3.5, R4): the management system's roles, the
// data areas their screens imply, and which items each area opens. Generated as a draft outside the repo, reviewed by
// hand, and imported by POST /api/access/roles/import (routes/access-import.ts): only an area a role has `approved`, and the
// items bound to it, add grants. `screens` and `unmatched` are shown, never imported. Version 2 adds `aliases`, which the
// import saves for the staff-list check (SPEC-LEFTOVERS L8). Shared with the app, which parses a picked file with the same
// schema before it sends it.
import { z } from "zod";

const AREA_ID = /^[a-z][a-z0-9-]{0,39}$/;
/** clinic.access.heldAreas when unset (S34-6): R5 stays off. The app marks these held until the server says which are. */
export const HELD_AREAS: readonly string[] = ["medical-records"];
/** The file's areas that wait for the PHI review: flagged phi, or named in `held` (S34-6). */
export const heldAreaIds = (mapping: RoleMapping, held: readonly string[]): string[] =>
  mapping.areas.filter((area) => area.phi || held.includes(area.id)).map(({ id }) => id);
const fold = (name: string) => name.trim().toLowerCase();
/** An alias's name as the staff-list check folds it (people-import/plan.ts): an alias the import saves is never one the
 * check finds taken by a role. */
export const aliasKey = (name: string) => name.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
const words = (max: number) => z.string().trim().min(1).max(max);
/** The app roles' names: a clinic role or an alias never takes one. */
export const APP_ROLE_NAMES: readonly string[] = ["owner", "admin", "head", "staff"];
const ROLE_NAME_MAX = 60;
const ALIASES_MAX = 50;

export const roleMappingSchema = z.object({
  format: z.literal("clinicle.role-mapping"),
  /** 2 allows `aliases`; a version-1 file reads as it always has. */
  version: z.union([z.literal(1), z.literal(2)]),
  areas: z.array(z.object({
    id: z.string().regex(AREA_ID),
    name: z.object({ en: words(80), ar: words(80) }).strict(),
    phi: z.boolean(),
    personal: z.boolean(),
    items: z.array(z.object({ kind: z.enum(["mapping-set", "knowledge-space", "api-tool"]), id: z.string().min(1).max(128) }).strict()).max(50).default([]),
  }).strict()).min(1).max(40)
    .refine((areas) => new Set(areas.map(({ id }) => id)).size === areas.length, "Each area id appears once."),
  roles: z.array(z.object({
    name: words(ROLE_NAME_MAX),
    description: z.string().trim().max(200).default(""),
    areas: z.array(z.object({
      id: z.string().min(1).max(40),
      status: z.enum(["proposed", "approved", "rejected"]),
      because: z.array(z.string().max(200)).max(40).default([]),
    }).strict()).max(40),
  }).strict()).min(1).max(500)
    .refine((roles) => new Set(roles.map(({ name }) => fold(name))).size === roles.length, "Each role name appears once."),
  screens: z.array(z.object({ id: z.string().regex(/^s\d{3}$/), name: z.string().max(200), area: z.string().max(40).nullable() }).strict()).max(1000).optional(),
  unmatched: z.array(z.object({ name: z.string().max(60), note: z.string().max(300) }).strict()).max(50).optional(),
  /** Version 2: a staff-list role name with no sheet of its own, for several of this file's roles, e.g. "Store Manager": its
   * Inventory and Pharmacy roles. The import saves them, replacing the saved ones; the staff-list check reads them. */
  aliases: z.record(z.string(), z.array(words(ROLE_NAME_MAX)).min(1).max(20)).optional(),
}).strict().superRefine((mapping, ctx) => {
  if (mapping.aliases === undefined) return;
  const refuse = (path: string[], message: string) => ctx.addIssue({ code: "custom", path: ["aliases", ...path], message });
  if (mapping.version === 1) return refuse([], "Aliases need version 2.");
  if (Object.keys(mapping.aliases).length > ALIASES_MAX) return refuse([], `At most ${ALIASES_MAX} aliases.`);
  // An alias names roles of this file only, so it never names another alias: aliases do not nest.
  const roles = new Set(mapping.roles.map(({ name }) => fold(name)));
  const taken = new Set([...mapping.roles.map(({ name }) => aliasKey(name)), ...APP_ROLE_NAMES]);
  const seen = new Set<string>();
  for (const [name, names] of Object.entries(mapping.aliases)) {
    const key = aliasKey(name);
    if (!key || name.trim().length > ROLE_NAME_MAX || seen.has(key) || taken.has(key)) {
      refuse([name], `An alias is a new name of 1 to ${ROLE_NAME_MAX} characters: not a role's, an app role's or another alias's.`);
    } else if (names.some((one) => !roles.has(fold(one))) || new Set(names.map(fold)).size !== names.length) {
      refuse([name], "An alias names roles defined in this file, each once.");
    }
    seen.add(key);
  }
});
export type RoleMapping = z.infer<typeof roleMappingSchema>;

/** One role of an import, as the server works it out: a new role, the grants a matched one lacks, nothing, or refused. */
export interface ImportPlanRole {
  /** As the file has it, trimmed. */
  name: string;
  roleId?: string;
  action: "create" | "update" | "same" | "refused";
  /** The grants it adds, as `clinic-data.use@mapping-set:ms_x`; none when refused. */
  add: string[];
  code?: string;
  errorKey?: string;
  errorParams?: Record<string, string>;
}
export interface ImportPlan {
  roles: ImportPlanRole[];
  totals: { create: number; update: number; same: number; refused: number; grants: number };
  /** Area ids a role or a screen names that the file's `areas` does not define: they add nothing. */
  unknownAreas: string[];
  /** A file that carries `aliases` only: how many, and whether they differ from the saved ones, which the import replaces. */
  aliases?: { count: number; replace: boolean };
}
