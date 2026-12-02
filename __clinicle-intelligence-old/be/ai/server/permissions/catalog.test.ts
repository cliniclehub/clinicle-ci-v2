// The permission catalog (SPEC §A-3.1, §A-4 tests 1 to 3, §D-4 T6 and T17): its areas row for row, its flags, the key
// ratchet, and an English and Arabic label for every word the editor shows.
import { describe, expect, it } from "vitest";

import ar from "../../../../fe/desktop/src/locales/ar.json" with { type: "json" };
import en from "../../../../fe/desktop/src/locales/en.json" with { type: "json" };
import { ACTIONS, AREAS, DEFAULT_ROUTE_PERMISSION, GROUPS, ITEM_KINDS, PERMISSIONS, RETIRED_PERMISSION_KEYS, SCOPES, permission } from "./catalog.ts";

const LETTERS = { V: "view", C: "create", E: "edit", D: "delete", X: "export", P: "print", A: "approve", U: "use" } as const;
const actionsOf = (letters: string) => [...letters].map((letter) => LETTERS[letter as keyof typeof LETTERS]);

/** §A-3.1, row for row: id, group, actions (V C E D X P A U), scopes, the item kinds per action, flags. */
const TABLE: ReadonlyArray<readonly [string, string, string, string, Record<string, string[]>, string]> = [
  ["bots", "bots", "VCEDAU", "all in headed", { view: ["bot"], edit: ["bot"], approve: ["bot"], use: ["bot"] }, ""],
  ["bot-tools", "bots", "VEA", "all headed", { view: ["bot"], edit: ["bot"], approve: ["bot"] }, "adminsOnly"],
  ["conversations", "bots", "EDX", "own", {}, ""],
  ["rooms", "bots", "VCEDU", "all in", {}, ""],
  ["knowledge", "knowledge", "VCEDU", "all headed", { view: ["bot", "knowledge-space"], use: ["bot", "knowledge-space"] }, ""],
  ["documents", "knowledge", "VCDX", "all in own", {}, ""],
  ["clinic-data", "clinic-data", "VEXU", "all in", { use: ["mapping-set", "api-tool"] }, ""],
  ["data-sources", "clinic-data", "VCEDA", "all", {}, "adminsOnly"],
  ["routines", "automation", "VCEDU", "all in headed own", {}, ""],
  ["webhooks", "automation", "VCED", "all in", {}, ""],
  ["people", "people", "VCE", "all headed", {}, "adminsOnly:E"],
  ["departments", "people", "VCEDA", "all headed", {}, ""],
  ["access", "people", "VCED", "all", {}, ""],
  ["access-map", "people", "VE", "all", {}, "adminsOnly"],
  ["activity", "reports", "VX", "all", {}, ""],
  ["settings-ai", "settings", "VE", "all", {}, "adminsOnly"],
  ["settings-bots", "settings", "VE", "all", {}, "adminsOnly"],
  ["settings-desktops", "settings", "VE", "all", {}, "adminsOnly"],
  ["settings-connections", "settings", "VE", "all", {}, "adminsOnly"],
  ["settings-devices", "settings", "VCD", "all", {}, "adminsOnly:CD"],
  ["settings-server", "settings", "VE", "all", {}, "adminsOnly"],
  ["settings-data", "settings", "VE", "all", {}, "adminsOnly"],
  ["settings-builder", "settings", "VEA", "all", {}, "adminsOnly"],
  ["owner-backups", "owner", "VCEDX", "", {}, "ownerOnly"],
  ["owner-hosted-ai", "owner", "VE", "", {}, "ownerOnly"],
  ["owner-clinic-rules", "owner", "VE", "", {}, "ownerOnly"],
  ["owner-ownership", "owner", "VE", "", {}, "ownerOnly"],
  ["owner-support-log", "owner", "V", "", {}, "ownerOnly"],
];

/** T6: every key the catalog has ever had. A key is never removed from here: a retired one moves to
 * RETIRED_PERMISSION_KEYS and is never used again. New keys are added at the end. */
const PINNED_KEYS = [
  "bots.view", "bots.create", "bots.edit", "bots.delete", "bots.approve", "bots.use",
  "bot-tools.view", "bot-tools.edit", "bot-tools.approve",
  "conversations.edit", "conversations.delete", "conversations.export",
  "rooms.view", "rooms.create", "rooms.edit", "rooms.delete", "rooms.use",
  "knowledge.view", "knowledge.create", "knowledge.edit", "knowledge.delete", "knowledge.use",
  "documents.view", "documents.create", "documents.delete", "documents.export",
  "clinic-data.view", "clinic-data.edit", "clinic-data.export", "clinic-data.use",
  "data-sources.view", "data-sources.create", "data-sources.edit", "data-sources.delete", "data-sources.approve",
  "routines.view", "routines.create", "routines.edit", "routines.delete", "routines.use",
  "webhooks.view", "webhooks.create", "webhooks.edit", "webhooks.delete",
  "people.view", "people.create", "people.edit",
  "departments.view", "departments.create", "departments.edit", "departments.delete", "departments.approve",
  "access.view", "access.create", "access.edit", "access.delete",
  "access-map.view", "access-map.edit",
  "activity.view", "activity.export",
  "settings-ai.view", "settings-ai.edit", "settings-bots.view", "settings-bots.edit", "settings-desktops.view", "settings-desktops.edit",
  "settings-connections.view", "settings-connections.edit", "settings-devices.view", "settings-devices.create", "settings-devices.delete",
  "settings-server.view", "settings-server.edit", "settings-data.view", "settings-data.edit",
  "settings-builder.view", "settings-builder.edit", "settings-builder.approve",
  "owner-backups.view", "owner-backups.create", "owner-backups.edit", "owner-backups.delete", "owner-backups.export",
  "owner-hosted-ai.view", "owner-hosted-ai.edit", "owner-clinic-rules.view", "owner-clinic-rules.edit", "owner-ownership.view", "owner-ownership.edit",
  "owner-support-log.view",
  "system.unlisted",
];

/** S-2: the keys that let their holder take over an account or run code on the server. */
const S2_AREAS = ["bot-tools", "settings-ai", "settings-bots", "settings-desktops", "settings-connections", "settings-server", "settings-data",
  "settings-builder", "data-sources", "access-map"];
/** S-2's single keys: a password reset hands over the account; a session delete signs other admins out; pairing is a
 * cautious default (admin-scope codes are already owner-only). */
const S2_KEYS = ["people.edit", "settings-devices.create", "settings-devices.delete"];

describe("the catalog", () => {
  it("is §A-3.1's table, row for row and in display order", () => {
    const shown = AREAS.map((area) => [area.id, area.group, area.actions, area.scopes, area.items ?? {},
      { ownerOnly: area.ownerOnly ?? false, adminsOnly: area.adminsOnly ?? false }]);
    expect(shown).toEqual(TABLE.map(([id, group, actions, scopes, items, flags]) => [id, group, actionsOf(actions), scopes ? scopes.split(" ") : [], items,
      { ownerOnly: flags === "ownerOnly", adminsOnly: flags === "adminsOnly" ? true : flags.startsWith("adminsOnly:") ? actionsOf(flags.slice("adminsOnly:".length)) : false }]));
    expect(ACTIONS).toEqual(["view", "create", "edit", "delete", "export", "print", "approve", "use"]);
    expect(SCOPES).toEqual(["all", "in", "headed", "own"]);
    expect(ITEM_KINDS).toEqual(["bot", "knowledge-space", "mapping-set", "api-tool"]);
    expect(GROUPS).toEqual([...new Set(TABLE.map(([, group]) => group))]);
  });

  it("makes one key per area and action, plus the hidden default route key", () => {
    expect([...PERMISSIONS.keys()]).toEqual([...AREAS.flatMap((area) => area.actions.map((action) => `${area.id}.${action}`)), DEFAULT_ROUTE_PERMISSION]);
    for (const [key, def] of PERMISSIONS) {
      expect(def.key, key).toBe(key);
      expect(`${def.area}.${def.action}`, key).toBe(key);
      expect(permission(key), key).toBe(def);
    }
    expect(permission(DEFAULT_ROUTE_PERMISSION)).toEqual({ key: "system.unlisted", area: "system", action: "unlisted", scopes: ["all"], hidden: true });
  });

  it("answers no definition for a key it does not have", () => {
    for (const key of ["", "bots", "bots.print", "people.delete", "system.view", "conversations.read", "toString", "constructor"]) {
      expect(permission(key), key).toBeNull();
    }
  });

  it("has no print action, owner-only areas only in the owner group, and adminsOnly exactly where S-2 puts it", () => {
    expect([...PERMISSIONS.values()].filter((def) => def.action === "print")).toEqual([]);
    expect(AREAS.filter((area) => area.ownerOnly).map((area) => area.id)).toEqual(AREAS.filter((area) => area.group === "owner").map((area) => area.id));
    const adminsOnly = [...PERMISSIONS.values()].filter((def) => def.adminsOnly).map((def) => def.key);
    expect(adminsOnly.sort()).toEqual([...PERMISSIONS.values()].filter((def) => S2_AREAS.includes(def.area) || S2_KEYS.includes(def.key)).map((def) => def.key).sort());
    expect([...PERMISSIONS.values()].filter((def) => def.hidden).map((def) => def.key)).toEqual(["system.unlisted"]);
    expect([...PERMISSIONS.values()].filter((def) => def.ownerOnly && def.adminsOnly)).toEqual([]);
  });

  it("names items only for actions the area has", () => {
    for (const area of AREAS) {
      for (const action of Object.keys(area.items ?? {})) expect(area.actions, `${area.id}.${action}`).toContain(action);
    }
  });
});

describe("the key ratchet (T6)", () => {
  it("keeps every pinned key, in the catalog or retired, and pins every new key", () => {
    const live = [...PERMISSIONS.keys()] as string[];
    expect(PINNED_KEYS.filter((key) => !live.includes(key) && !RETIRED_PERMISSION_KEYS.has(key))).toEqual([]);
    expect(live.filter((key) => !PINNED_KEYS.includes(key))).toEqual([]);
    expect(new Set(PINNED_KEYS).size).toBe(PINNED_KEYS.length);
  });

  it("never reuses a retired key", () => {
    expect([...RETIRED_PERMISSION_KEYS].filter((key) => PERMISSIONS.has(key as never))).toEqual([]);
    for (const key of RETIRED_PERMISSION_KEYS) expect(permission(key), key).toBeNull();
  });
});

describe("the catalog's words (T17)", () => {
  const shown = [...PERMISSIONS.values()].filter((def) => !def.hidden);
  const keys = [
    ...GROUPS.map((group) => `permissions.group.${group}`),
    ...AREAS.map((area) => `permissions.area.${area.id}`),
    ...ACTIONS.map((action) => `permissions.action.${action}`),
    ...SCOPES.map((scope) => `permissions.scope.${scope}`),
    ...shown.map((def) => `permissions.help.${def.key}`),
    "permissions.flag.adminsOnly", "permissions.help.adminsOnly",
    ...["owner", "admin", "head", "staff"].map((role) => `roles.app.${role}`),
  ];

  it("has an English and an Arabic line for every group, area, action, scope, key and flag", () => {
    const english = en as Record<string, string>;
    const arabic = ar as Record<string, string>;
    expect(keys.filter((key) => !english[key]?.trim())).toEqual([]);
    expect(keys.filter((key) => !arabic[key]?.trim())).toEqual([]);
  });

  it("gives the hidden key no words", () => {
    expect(Object.keys(en).filter((key) => key.includes("system.unlisted") || key === "permissions.area.system")).toEqual([]);
  });
});
