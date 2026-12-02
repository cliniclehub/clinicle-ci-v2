// Spec D test 7 (D2): the pages a clinic account sees, by role. `clinic` says people sign in with accounts here.
import { beforeEach, describe, expect, it } from "vitest";
import { setLocale, t } from "@/lib/i18n";
import { fullContext, pageById, searchSettings, visiblePages, type SettingsContext } from "./settings-index";

beforeEach(() => setLocale("en"));

const ids = (ctx: SettingsContext) => visiblePages(ctx).map((page) => page.id);
const find = (query: string, ctx: SettingsContext) => searchSettings(query, ctx, (entry) => t(entry.labelKey), (page) => t(page.labelKey));
const found = (query: string, id: string, ctx: SettingsContext) => find(query, ctx).some((hit) => hit.entry.id === id);
const clinic = (over: Partial<SettingsContext> = {}) =>
  fullContext({ desktop: false, here: false, cloud: false, plan: false, environments: false, clinic: true, admin: false, owner: false, ...over });
const NEVER_FOR_STAFF = ["ai", "desktops", "usage", "transfer", "data", "knowledge", "vault", "people"];

describe("a clinic server's accounts", () => {
  it("shows staff Overview, Phone & devices, Account, This app and Appearance, with Your bots and General in Advanced", () => {
    expect(ids(clinic({ advanced: false }))).toEqual(["overview", "phone", "account", "app", "appearance"]);
    expect(ids(clinic())).toEqual(["overview", "phone", "bots", "account", "app", "general", "appearance"]);
    for (const page of NEVER_FOR_STAFF) expect(ids(clinic())).not.toContain(page);
  });

  it("adds People, and Knowledge Bases even in Simple, for a head of department", () => {
    expect(ids(clinic({ manager: true, advanced: false }))).toEqual(["overview", "phone", "people", "knowledge", "account", "app", "appearance"]);
    for (const page of ["ai", "desktops", "usage", "transfer", "data", "vault"] as const) expect(ids(clinic({ manager: true }))).not.toContain(page);
  });

  it("keeps a Team Cloud manager's Knowledge Bases in Advanced only, as before", () => {
    const manager = fullContext({ desktop: false, here: false, cloud: true, team: true, plan: false, environments: false, admin: false, manager: true });
    expect(ids({ ...manager, advanced: false })).not.toContain("knowledge");
    expect(ids(manager)).toContain("knowledge");
  });

  it("gives an admin the admin pages and People but not Import & export; the owner gets that too", () => {
    const admin = ids(clinic({ admin: true }));
    for (const page of ["ai", "desktops", "usage", "data", "knowledge", "vault", "people"]) expect(admin).toContain(page);
    expect(admin).not.toContain("transfer");
    expect(ids(clinic({ admin: true, owner: true }))).toContain("transfer");
  });

  it("still offers a person admin People in the desktop app's own window, and a person who is no admin nothing there", () => {
    expect(ids(clinic({ desktop: true, admin: true }))).toContain("people");
    expect(ids(clinic({ desktop: true }))).not.toContain("people");
  });

  it("offers Roles, a wide page, to a clinic account that may see permissions, and to nobody else", () => {
    expect(ids(clinic({ admin: true }))).not.toContain("roles");
    expect(ids(clinic({ admin: true, accessView: true }))).toContain("roles");
    expect(ids(clinic({ accessView: true, advanced: false }))).toContain("roles");
    expect(ids(fullContext({ accessView: true })), "not a clinic server").not.toContain("roles");
    expect(pageById("roles").wide).toBe(true);
    expect(pageById("people").wide).toBeUndefined();
  });

  it("leaves a loopback owner's pages as they were", () => {
    expect(ids(fullContext())).toContain("transfer");
    expect(ids(fullContext())).toContain("vault");
    expect(ids(fullContext({ desktop: true }))).not.toContain("people");
  });

  it("finds Activity in the desktop window for a person admin only, and Conversations for an admin on a clinic server", () => {
    expect(found("activity", "activity", clinic({ desktop: true, admin: true }))).toBe(true);
    expect(found("activity", "activity", fullContext({ desktop: true }))).toBe(false);
    expect(found("conversations", "conversations", clinic({ admin: true, conversationsPrivate: true }))).toBe(true);
    expect(found("conversations", "conversations", clinic({ admin: true })), "a clinic server not shared yet answers not found").toBe(false);
    expect(found("conversations", "conversations", clinic())).toBe(false);
    expect(found("conversations", "conversations", fullContext({ desktop: false, admin: true }))).toBe(false);
  });
});
