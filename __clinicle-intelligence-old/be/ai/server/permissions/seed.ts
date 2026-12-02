// What the app roles hold by seed (docs/features/roles-and-access/SPEC.md §A-3.2): today's behaviour, as permissions.
// The seeds are code and the clinic's ticks and unticks on them are stored deltas (§D-3.1 R3), so a key added here in a
// later release reaches every holder at once. Membership is derived, never stored: Admin and Staff are people.role,
// Head of department is anyone named in a department's managers (added to Staff or Admin), and the Owner holds every
// key, owner-only included, through ownerAuthority (fixed; no seed). goldens/seeded-roles.json is this table's copy for
// review and for the Python port.
import type { PermissionKey, Scope } from "./catalog.ts";

export type SeededRole = "admin" | "head" | "staff";
export interface SeedGrant { key: PermissionKey; scope: Scope }

const at = (scope: Scope, ...keys: PermissionKey[]): SeedGrant[] => keys.map((key) => ({ key, scope }));

export const SEED: Readonly<Record<SeededRole, readonly SeedGrant[]>> = {
  staff: [
    ...at("in", "bots.view", "bots.use"),
    ...at("own", "conversations.edit", "conversations.delete", "conversations.export"),
    ...at("in", "rooms.view", "rooms.edit", "rooms.use"),
    // A staff member's documents follow the conversations they read.
    ...at("in", "documents.view", "documents.create", "documents.export"), ...at("own", "documents.delete"),
    // Their bots export clinic data today (data_export); an admin can untick it for a role or a person.
    ...at("in", "clinic-data.view", "clinic-data.export", "clinic-data.use"),
    // Seeing the routines of the bots they see keeps today's visibility; changing one is its author's (G2).
    ...at("in", "routines.view"), ...at("own", "routines.create", "routines.edit", "routines.delete", "routines.use"),
    ...at("in", "webhooks.view"),
  ],
  // No departments.approve: a head's additions wait for an admin (G4).
  head: [
    ...at("headed", "bots.create", "bots.edit", "bots.approve"),
    ...at("headed", "knowledge.view", "knowledge.create", "knowledge.edit", "knowledge.delete", "knowledge.use"),
    ...at("headed", "routines.edit", "routines.delete", "routines.use"),
    ...at("headed", "people.view", "people.create"),
    ...at("headed", "departments.view", "departments.edit"),
  ],
  admin: [
    ...at("all", "bots.view", "bots.create", "bots.edit", "bots.delete", "bots.approve", "bots.use"),
    ...at("all", "bot-tools.view", "bot-tools.edit", "bot-tools.approve"),
    ...at("own", "conversations.edit", "conversations.delete", "conversations.export"),
    ...at("all", "rooms.view", "rooms.create", "rooms.edit", "rooms.delete", "rooms.use"),
    ...at("all", "knowledge.view", "knowledge.create", "knowledge.edit", "knowledge.delete", "knowledge.use"),
    ...at("all", "documents.view", "documents.create", "documents.delete", "documents.export"),
    ...at("all", "clinic-data.view", "clinic-data.edit", "clinic-data.export", "clinic-data.use"),
    ...at("all", "data-sources.view", "data-sources.create", "data-sources.edit", "data-sources.delete", "data-sources.approve"),
    ...at("all", "routines.view", "routines.create", "routines.edit", "routines.delete", "routines.use"),
    ...at("all", "webhooks.view", "webhooks.create", "webhooks.edit", "webhooks.delete"),
    ...at("all", "people.view", "people.create", "people.edit"),
    ...at("all", "departments.view", "departments.create", "departments.edit", "departments.delete", "departments.approve"),
    // A new power: nobody edits roles today because none exist (§R).
    ...at("all", "access.view", "access.create", "access.edit", "access.delete"),
    ...at("all", "access-map.view", "access-map.edit"),
    ...at("all", "activity.view", "activity.export"),
    ...at("all", "settings-ai.view", "settings-ai.edit", "settings-bots.view", "settings-bots.edit", "settings-desktops.view", "settings-desktops.edit"),
    ...at("all", "settings-connections.view", "settings-connections.edit", "settings-devices.view", "settings-devices.create", "settings-devices.delete"),
    ...at("all", "settings-server.view", "settings-server.edit", "settings-data.view", "settings-data.edit"),
    ...at("all", "settings-builder.view", "settings-builder.edit", "settings-builder.approve"),
    // Fixed: the default for a route no rule declares (§2).
    ...at("all", "system.unlisted"),
  ],
};
