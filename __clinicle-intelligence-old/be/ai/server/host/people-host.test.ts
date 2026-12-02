import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SignInAllowList } from "../account-signin.ts";
import type { ApprovalMode } from "../../shared/approval-mode.ts";
import { personKey } from "../person-key.ts";
import { createPeopleStore, PEOPLE_FILE, PERSON_SESSION_PREFIX, type PeopleStore, type Person } from "../people-store.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { Scope, SessionRecord } from "../sessions.ts";
import { createTeamRoles } from "../team-roles.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { clinicApproval, createPeopleHost, signInListsInFile } from "./people-host.ts";

let dir: string;
let people: PeopleStore;
let list: SignInAllowList;
let configSaved: Array<(before?: Record<string, unknown>, after?: Record<string, unknown>) => void>;
let ceiling: ApprovalMode;
const signInList = vi.fn(() => list);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-people-host-"));
  people = createPeopleStore(join(dir, PEOPLE_FILE), { now: () => 1_000 });
  list = { admins: [], members: [] };
  configSaved = [];
  ceiling = "auto";
  signInList.mockClear();
});
afterEach(async () => {
  people.close();
  await removeTempDir(dir);
});

const host = (excluded = false) => createPeopleHost({
  people, signInList, excluded: () => excluded, onConfigSaved: (listener) => { configSaved.push(listener); }, now: () => 7_000,
  roles: () => createTeamRoles(dir), approval: () => ({ approvalDefault: "ask", approvalCeiling: ceiling }),
  bot: (botId) => ({ "nurse-bot": { section: "Nursing" }, "desk-bot": { section: "Front Desk" }, "nurse-chief": { section: "Nursing", chiefOfStaff: true } } as Record<string, { section: string; chiefOfStaff?: boolean }>)[botId],
});

describe("who an email is", () => {
  it("is their row when they have one, else the sign-in lists as before", () => {
    const people_ = host();
    list = { admins: ["ada@clinic.example", "@clinic.example"], members: ["dee@other.example"] };
    people.create({ email: "ada@clinic.example", role: "staff" });
    const bo = people.create({ email: "bo@clinic.example", role: "admin" });
    people.create({ email: "owner@clinic.example", role: "owner" });
    people.create({ email: "support@clinic.example", role: "platform" });
    expect(people_.scopesForEmail("ADA@clinic.example")).toEqual(["client"]);
    expect(people_.scopesForEmail("bo@clinic.example")).toEqual(["admin", "client"]);
    expect(people_.scopesForEmail("owner@clinic.example")).toEqual(["admin", "client"]);
    expect(people_.scopesForEmail("support@clinic.example")).toBeNull();
    expect(people_.scopesForEmail("cy@clinic.example")).toEqual(["admin", "client"]);
    expect(people_.scopesForEmail("dee@other.example")).toEqual(["client"]);
    expect(people_.scopesForEmail("eve@nowhere.example")).toBeNull();
    people.update(bo.id, { status: "disabled" });
    expect(people_.scopesForEmail("bo@clinic.example")).toBeNull();
  });

  it("reads the sign-in lists once for a whole recheck", () => {
    const resolve = host().emailScopes();
    expect(signInList).toHaveBeenCalledTimes(1);
    resolve("a@clinic.example");
    resolve("b@clinic.example");
    expect(signInList).toHaveBeenCalledTimes(1);
  });
});

describe("a shared clinic server", () => {
  it("is shared from the second person on, writes the marker once, and tells its listeners once", () => {
    const people_ = host();
    const turnedOn = vi.fn();
    people_.onShared(turnedOn);
    expect(people_.clinicShared()).toBe(false);
    people.create({ email: "ada@clinic.example", role: "owner" });
    expect(people_.clinicShared()).toBe(false);
    people.create({ email: "support@clinicle.example", role: "platform" });
    expect(people_.clinicShared()).toBe(false);
    people.create({ email: "bo@clinic.example", role: "staff" });
    expect(people_.clinicShared()).toBe(true);
    expect(people.meta("shared_since")).toBe("7000");
    expect(turnedOn).toHaveBeenCalledTimes(1);
    people.create({ email: "cy@clinic.example", role: "staff" });
    expect(people_.clinicShared()).toBe(true);
    expect(turnedOn).toHaveBeenCalledTimes(1);
  });

  it("is shared by a sign-in list that lets more than one person in, noticed when the config is saved", () => {
    const people_ = host();
    expect(people_.clinicShared()).toBe(false);
    list = { admins: ["ada@clinic.example"], members: ["bo@clinic.example"] };
    expect(people_.clinicShared()).toBe(false);
    for (const listener of configSaved) listener();
    expect(people_.clinicShared()).toBe(true);
  });

  it("never turns back: the marker keeps it shared after the lists empty, and on the next start", () => {
    list = { admins: ["@clinic.example"], members: [] };
    expect(host().clinicShared()).toBe(true);
    list = { admins: [], members: [] };
    const again = host();
    const turnedOn = vi.fn();
    again.onShared(turnedOn);
    expect(again.clinicShared()).toBe(true);
    expect(turnedOn).not.toHaveBeenCalled();
  });

  it("B10: stays shared in the same run when the lists drop back to one person, and tells its listeners only once", () => {
    const people_ = host();
    const turnedOn = vi.fn();
    people_.onShared(turnedOn);
    list = { admins: ["ada@clinic.example"], members: ["bo@clinic.example"] };
    for (const listener of configSaved) listener();
    expect(people_.clinicShared()).toBe(true);
    list = { admins: ["ada@clinic.example"], members: [] };
    for (const listener of configSaved) listener();
    expect(people_.clinicShared()).toBe(true);
    expect(turnedOn).toHaveBeenCalledTimes(1);
  });

  it("tells a listener that registers after the switch in this run", () => {
    const people_ = host();
    people.create({ email: "ada@clinic.example", role: "admin" });
    people.create({ email: "bo@clinic.example", role: "staff" });
    expect(people_.clinicShared()).toBe(true);
    const late = vi.fn();
    people_.onShared(late);
    expect(late).toHaveBeenCalledTimes(1);
  });

  it("is never shared on a Cloud home, a hosted workspace or in the desktop app, and writes no marker there", () => {
    const people_ = host(true);
    people.create({ email: "ada@clinic.example", role: "admin" });
    people.create({ email: "bo@clinic.example", role: "staff" });
    expect(people_.clinicShared()).toBe(false);
    expect(people.meta("shared_since")).toBeNull();
  });

  it("works it out at a change, not at every question", () => {
    const people_ = host();
    people_.clinicShared();
    const reads = signInList.mock.calls.length;
    for (let i = 0; i < 5; i += 1) people_.clinicShared();
    expect(signInList).toHaveBeenCalledTimes(reads);
  });
});

describe("taking a migrated address off the sign-in lists", () => {
  const MIGRATED = "2026-11-18T00:00:00.000Z";
  let listed: SignInAllowList;
  let actor: RequestAuth | null;
  let rows: Array<{ auth: RequestAuth | null; row: Record<string, unknown> }>;
  beforeEach(() => { actor = null; rows = []; });
  let previous: SignInAllowList;
  const following = (excluded = false, listedInConfig: () => Readonly<Record<"admins" | "members", readonly string[]>> | null = () => listed) => {
    previous = listed;
    return createPeopleHost({
      people, signInList: () => listed, excluded: () => excluded, onConfigSaved: (listener) => { configSaved.push(listener); }, listedInConfig,
      configActor: () => actor, record: (auth, row) => { rows.push({ auth, row: row as unknown as Record<string, unknown> }); },
    });
  };
  /** A config save as saveConfig reports it: the file just before (by default the last save) and after. */
  const saved = (before: SignInAllowList = previous) => {
    for (const listener of configSaved) listener({ signIn: before }, { signIn: listed });
    previous = listed;
  };
  const statusRow = (person: Person) => ({
    category: "people", action: "account.update", target: { kind: "person", id: person.id, name: person.email },
    changed: ["status"], before: { status: "active" }, after: { status: "disabled" },
  });

  it("disables the row migration made for it, on a save or an edit of the file, and leaves every other row alone", () => {
    listed = { admins: ["boss@clinic.example"], members: ["ada@clinic.example", "cy@clinic.example", "@clinic.example"] };
    const boss = people.create({ email: "boss@clinic.example", role: "admin", createdBy: "migration" });
    const ada = people.create({ email: "ada@clinic.example", role: "staff", createdBy: "migration" });
    const cy = people.create({ email: "cy@clinic.example", role: "staff", createdBy: "cli" });
    const dee = people.create({ email: "dee@clinic.example", role: "staff", createdBy: "migration" });
    people.create({ email: "owner@clinic.example", role: "owner", createdBy: "cli" });
    people.setMeta("migrated_at", MIGRATED);
    const host_ = following();
    expect(host_.scopesForEmail("ada@clinic.example")).toEqual(["client"]);
    // Settings (a config save): Ada and Cy off the list. Cy's account was made with the CLI, Dee's was never listed.
    listed = { admins: ["boss@clinic.example"], members: ["@clinic.example"] };
    saved();
    expect([people.get(ada.id)?.status, people.get(cy.id)?.status, people.get(dee.id)?.status]).toEqual(["disabled", "active", "active"]);
    expect(host_.scopesForEmail("ada@clinic.example")).toBeNull();
    // An edit of config.json outside the server (openmausbot access remove, the fleet agent): noticed at the next question.
    listed = { admins: [], members: ["@clinic.example"] };
    expect(host_.emailScopes()("boss@clinic.example")).toBeNull();
    expect(people.get(boss.id)?.status).toBe("disabled");
  });

  it("leaves a row enabled again later to Settings → People, and an owner to an ownership transfer", () => {
    listed = { admins: ["boss@clinic.example"], members: ["ada@clinic.example"] };
    const boss = people.create({ email: "boss@clinic.example", role: "admin", createdBy: "migration" });
    const ada = people.create({ email: "ada@clinic.example", role: "staff", createdBy: "migration" });
    people.setMeta("migrated_at", MIGRATED);
    const host_ = following();
    host_.clinicShared();
    expect(host_.scopesForEmail("ada@clinic.example")).toEqual(["client"]);
    people.assignOwner(boss.id);
    listed = { admins: [], members: [] };
    saved();
    expect([people.get(boss.id)?.status, people.get(ada.id)?.status]).toEqual(["active", "disabled"]);
    people.update(ada.id, { status: "active" });
    listed = { admins: ["x@clinic.example"], members: [] };
    saved();
    expect(people.get(ada.id)?.status).toBe("active");
  });

  it("notes migration's rows when it starts, so the first removal after migration counts", () => {
    listed = { admins: [], members: ["ada@clinic.example", "bo@clinic.example"] };
    const ada = people.create({ email: "ada@clinic.example", role: "staff", createdBy: "migration" });
    people.create({ email: "bo@clinic.example", role: "staff", createdBy: "migration" });
    people.setMeta("migrated_at", MIGRATED);
    const host_ = following();
    expect((JSON.parse(people.meta("list_rows") ?? "[]") as string[]).sort()).toEqual(["ada@clinic.example", "bo@clinic.example"]);
    // Taken off before anything asked who anyone is.
    listed = { admins: [], members: ["bo@clinic.example"] };
    host_.scopesForEmail("bo@clinic.example");
    expect(people.get(ada.id)?.status).toBe("disabled");
    expect(rows).toEqual([{ auth: null, row: statusRow(people.get(ada.id)!) }]);
  });

  it("changes nothing while config.json can't be read, and nothing once it is fixed", () => {
    const file = join(dir, "config.json");
    const good = JSON.stringify({ signIn: { admins: [], members: ["ada@clinic.example"] } });
    writeFileSync(file, good);
    const ada = people.create({ email: "ada@clinic.example", role: "staff", createdBy: "migration" });
    people.setMeta("migrated_at", MIGRATED);
    const host_ = following(false, () => signInListsInFile(file));
    for (const broken of ['{ "signIn": { "admins": [], "members": ["ada@clinic.example"], } }', "", "[]", null]) {
      if (broken === null) rmSync(file);
      else writeFileSync(file, broken);
      saved();
      host_.scopesForEmail("ada@clinic.example");
      expect(people.get(ada.id)?.status, String(broken)).toBe("active");
    }
    writeFileSync(file, good);
    saved();
    expect(host_.scopesForEmail("ada@clinic.example")).toEqual(["client"]);
    expect(rows).toEqual([]);
  });

  it("in a settings save, disables only what that person could disable in Settings → People, and records each", () => {
    listed = { admins: [], members: ["mia@clinic.example", "sam@clinic.example"] };
    people.create({ email: "owner@clinic.example", role: "owner", createdBy: "cli" });
    const adm = people.create({ email: "adm@clinic.example", role: "admin", createdBy: "cli" });
    const mia = people.create({ email: "mia@clinic.example", role: "staff", createdBy: "migration" });
    const sam = people.create({ email: "sam@clinic.example", role: "staff", createdBy: "migration" });
    people.setMeta("migrated_at", MIGRATED);
    const host_ = following();
    people.update(mia.id, { role: "admin" });
    // An admin takes both off: Sam (staff) is disabled; Mia, an admin now, only the owner disables.
    actor = signedIn(adm);
    listed = { admins: [], members: [] };
    saved();
    expect([people.get(mia.id)?.status, people.get(sam.id)?.status]).toEqual(["active", "disabled"]);
    expect(rows).toEqual([{ auth: actor, row: statusRow(people.get(sam.id)!) }]);
    // Mia stays an ordinary account: a later change by the owner does not reach back.
    actor = signedIn(people.owner()!);
    listed = { admins: [], members: ["x@clinic.example"] };
    saved();
    expect(host_.scopesForEmail("mia@clinic.example")).toEqual(["admin", "client"]);
  });

  it("credits a save only with what it took off: a later question, or an edit of the file before the save, is the command line's", () => {
    listed = { admins: ["boss@clinic.example", "cy@clinic.example"], members: [] };
    people.create({ email: "owner@clinic.example", role: "owner", createdBy: "cli" });
    const adm = people.create({ email: "adm@clinic.example", role: "admin", createdBy: "cli" });
    const boss = people.create({ email: "boss@clinic.example", role: "admin", createdBy: "migration" });
    const cy = people.create({ email: "cy@clinic.example", role: "admin", createdBy: "migration" });
    people.setMeta("migrated_at", MIGRATED);
    const host_ = following();
    // An admin saves something else; their request's identity lingers in the timers and streams it set going.
    actor = signedIn(adm);
    saved();
    // openmausbot access remove takes Boss off the file, and a question asked later (from one of those) notices it.
    listed = { admins: ["cy@clinic.example"], members: [] };
    host_.scopesForEmail("boss@clinic.example");
    expect(people.get(boss.id)?.status).toBe("disabled");
    // An edit of the file nobody has noticed yet, then the admin saves something else: still the command line's.
    listed = { admins: [], members: [] };
    saved(listed);
    expect(people.get(cy.id)?.status).toBe("disabled");
    expect(rows).toEqual([{ auth: null, row: statusRow(people.get(boss.id)!) }, { auth: null, row: statusRow(people.get(cy.id)!) }]);
  });

  it("never disables the person who saves, nor the last admin while there is no owner", () => {
    listed = { admins: ["boss@clinic.example", "ann@clinic.example"], members: [] };
    const boss = people.create({ email: "boss@clinic.example", role: "admin", createdBy: "migration" });
    const ann = people.create({ email: "ann@clinic.example", role: "admin", createdBy: "migration" });
    people.setMeta("migrated_at", MIGRATED);
    following();
    // Boss takes himself off: his own row stays.
    actor = signedIn(boss);
    listed = { admins: ["ann@clinic.example"], members: [] };
    saved();
    expect(people.get(boss.id)?.status).toBe("active");
    // Boss is disabled in Settings → People: Ann is the last active admin, and no owner is set.
    people.update(boss.id, { status: "disabled" });
    // An edit of the file takes Ann, the last active admin, off: she stays.
    actor = null;
    listed = { admins: [], members: [] };
    saved();
    expect(people.get(ann.id)?.status).toBe("active");
    expect(rows).toEqual([]);
  });

  it("changes nothing before migration, or on a Cloud home, a hosted workspace or the desktop app", () => {
    listed = { admins: [], members: ["ada@clinic.example"] };
    const ada = people.create({ email: "ada@clinic.example", role: "staff", createdBy: "migration" });
    const before = following();
    listed = { admins: [], members: [] };
    saved();
    expect(before.scopesForEmail("ada@clinic.example")).toEqual(["client"]);
    people.setMeta("migrated_at", MIGRATED);
    listed = { admins: [], members: ["ada@clinic.example"] };
    const excluded = following(true);
    listed = { admins: [], members: [] };
    excluded.scopesForEmail("ada@clinic.example");
    expect(people.get(ada.id)?.status).toBe("active");
  });
});

const signedIn = (person: Person | null, scopes: Scope[] = person ? (person.role === "owner" || person.role === "admin" ? ["admin", "client"] : ["client"]) : ["client"], extra: Partial<SessionRecord> = {}): RequestAuth => ({
  kind: "session", via: "cookie", scopes,
  session: {
    id: `s_${person?.id ?? "device"}`, label: "Browser", scopes, createdAt: 1, lastSeenAt: 1, expiresAt: 2, tokenHash: "x",
    ...(person ? { userId: `${PERSON_SESSION_PREFIX}${person.id}`, ...(person.role === "platform" ? {} : { email: person.email }) } : {}), ...extra,
  } as SessionRecord,
});
const LOCAL: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const SERVICE: RequestAuth = { kind: "loopback", scopes: ["client"], trust: "service" };

describe("roles", () => {
  it("roleOf: the machine, the service, then the person's row, then the session's scopes", () => {
    const people_ = host();
    const owner = people.create({ email: "owner@clinic.example", role: "owner" });
    const admin = people.create({ email: "admin@clinic.example", role: "admin" });
    const staff = people.create({ email: "staff@clinic.example", role: "staff" });
    const platform = people.create({ email: "support@clinicle.example", role: "platform" });
    expect(people_.roleOf(LOCAL)).toBe("local");
    expect(people_.roleOf(SERVICE)).toBe("service");
    expect(people_.roleOf(signedIn(owner))).toBe("owner");
    expect(people_.roleOf(signedIn(admin))).toBe("admin");
    expect(people_.roleOf(signedIn(staff))).toBe("staff");
    expect(people_.roleOf(signedIn(platform))).toBe("platform");
    // An email-code session of the admin's address is the admin; a paired device by its scopes.
    expect(people_.roleOf(signedIn(null, ["admin", "client"], { email: "admin@clinic.example" }))).toBe("admin");
    expect(people_.roleOf(signedIn(null, ["admin", "client"]))).toBe("admin");
    expect(people_.roleOf(signedIn(null, ["client"]))).toBe("staff");
    people.update(staff.id, { status: "disabled" });
    expect(people_.roleOf(signedIn(people.get(staff.id)!, ["admin", "client"]))).toBe("staff");
  });

  it("ownerAuthority: the owner and the machine's owner; an admin only while there is no owner", () => {
    const people_ = host();
    const admin = people.create({ email: "admin@clinic.example", role: "admin" });
    expect(people_.ownerAuthority(signedIn(admin))).toBe(true);
    expect(people_.ownerAuthority(LOCAL)).toBe(true);
    expect(people_.ownerAuthority(SERVICE)).toBe(false);
    const owner = people.create({ email: "owner@clinic.example", role: "owner" });
    expect(people_.ownerAuthority(signedIn(admin))).toBe(false);
    expect(people_.ownerAuthority(signedIn(owner))).toBe(true);
  });

  it("actorFor: a staff member who heads a department is a head", () => {
    const people_ = host();
    const head = people.create({ email: "head@clinic.example", role: "staff" });
    const admin = people.create({ email: "admin@clinic.example", role: "admin" });
    createTeamRoles(dir).set("Nursing", { members: ["head@clinic.example", "admin@clinic.example"], managers: ["head@clinic.example", "admin@clinic.example"], access: "chat" });
    expect(people_.actorFor(signedIn(head))).toEqual({ kind: "head", id: head.id, heads: ["Nursing"] });
    expect(people_.actorFor(signedIn(admin))).toEqual({ kind: "admin", id: admin.id, ownerless: true });
    expect(people_.actorFor(LOCAL)).toEqual({ kind: "local" });
    expect(people_.actorFor(SERVICE)).toEqual({ kind: "staff", id: null });
  });

  it("adminPerson: the person key of an active owner or admin row, or of a named sign-in list admin with no row", () => {
    const people_ = host();
    list = { admins: ["legacy@clinic.example", "@clinic.example"], members: [] };
    const admin = people.create({ email: "admin@clinic.example", role: "admin" });
    people.create({ email: "staff@clinic.example", role: "staff" });
    people.create({ email: "owner@clinic.example", role: "owner" });
    const key = (email: string) => personKey({ id: "", email });
    expect(people_.adminPerson(key("admin@clinic.example"))).toBe(true);
    expect(people_.adminPerson(key("owner@clinic.example"))).toBe(true);
    expect(people_.adminPerson(key("legacy@clinic.example"))).toBe(true);
    expect(people_.adminPerson(key("staff@clinic.example"))).toBe(false);
    expect(people_.adminPerson(key("someone@clinic.example"))).toBe(false);
    people.update(admin.id, { status: "disabled" });
    expect(people_.adminPerson(key("admin@clinic.example"))).toBe(false);
  });

  it("emailOfPerson (E-K11): an active account's address or a named sign-in list address; never a disabled one or the platform admin", () => {
    const people_ = host();
    list = { admins: [], members: ["Legacy@Clinic.example", "@clinic.example"] };
    const ada = people.create({ email: "ada@clinic.example", role: "staff" });
    people.create({ email: "support@clinic.example", role: "platform" });
    const key = (email: string) => personKey({ id: "", email });
    expect(people_.emailOfPerson(key("ada@clinic.example"))).toBe("ada@clinic.example");
    expect(people_.emailOfPerson(key("legacy@clinic.example"))).toBe("legacy@clinic.example");
    expect(people_.emailOfPerson(key("support@clinic.example"))).toBeNull();
    expect(people_.emailOfPerson(key("nobody@clinic.example"))).toBeNull();
    people.update(ada.id, { status: "disabled" });
    expect(people_.emailOfPerson(key("ada@clinic.example")), "a disabled person is in no department").toBeNull();
  });

  it("personOfKey: the account behind a person key, with its name, else nobody; never the platform admin", () => {
    const people_ = host();
    const key = (email: string) => personKey({ id: "", email });
    people.create({ email: "ada@clinic.example", name: "Ada Lovelace", role: "staff" });
    people.create({ email: "bob@clinic.example", role: "staff" });
    people.create({ email: "support@clinicle.example", role: "platform" });
    expect(people_.personOfKey(key("ada@clinic.example"))).toEqual({ email: "ada@clinic.example", name: "Ada Lovelace" });
    expect(people_.nameOfPerson(key("ada@clinic.example"))).toBe("Ada Lovelace");
    expect(people_.nameOfPerson(key("bob@clinic.example"))).toBe("bob@clinic.example");
    expect(people_.personOfKey(key("support@clinicle.example"))).toBeUndefined();
    expect(people_.nameOfPerson(key("someone@clinic.example"))).toBeUndefined();
    people.create({ email: "cy@clinic.example", name: "Cy", role: "staff" });
    expect(people_.nameOfPerson(key("cy@clinic.example")), "a new account, at once").toBe("Cy");
  });
});

describe("the session answer", () => {
  it("names the person, their role, departments and heads, and the clinic; ownerSet only to owner, admins and the platform admin", () => {
    const people_ = host();
    const head = people.create({ email: "head@clinic.example", name: "Hana", role: "staff", demo: true });
    const admin = people.create({ email: "admin@clinic.example", role: "admin" });
    createTeamRoles(dir).set("Nursing", { members: ["head@clinic.example"], managers: ["head@clinic.example"], access: "chat" });
    createTeamRoles(dir).set("Front Desk", { members: ["head@clinic.example"], managers: [], access: "chat" });
    expect(people_.sessionFields(signedIn(head))).toEqual({
      role: "staff",
      person: { id: head.id, email: "head@clinic.example", name: "Hana", role: "staff", heads: ["Nursing"], departments: ["Front Desk", "Nursing"] },
      clinic: { shared: true, approvalDefault: "ask", approvalCeiling: "auto" },
      demo: true,
    });
    expect(people_.sessionFields(signedIn(admin))).toMatchObject({ role: "admin", clinic: { shared: true, ownerSet: false } });
  });

  it("gives the platform admin no person, and a paired device no person", () => {
    const people_ = host();
    const platform = people.create({ email: "support@clinicle.example", role: "platform" });
    people.create({ email: "owner@clinic.example", role: "owner" });
    expect(people_.sessionFields(signedIn(platform))).toEqual({ role: "platform", platform: true, clinic: { shared: false, approvalDefault: "ask", approvalCeiling: "auto", ownerSet: true } });
    expect(people_.sessionFields(signedIn(null, ["client"]))).toEqual({ role: "staff", clinic: { shared: false, approvalDefault: "ask", approvalCeiling: "auto" } });
  });

  it("tells a local caller whether it is the machine's owner or a service, and says nothing off a clinic server", () => {
    expect(host().sessionFields(LOCAL)).toEqual({ role: "local" });
    expect(host().sessionFields(SERVICE)).toEqual({ role: "service" });
    const owner = people.create({ email: "owner@clinic.example", role: "owner" });
    expect(host(true).sessionFields(signedIn(owner))).toEqual({});
    expect(host(true).sessionFields(LOCAL)).toEqual({});
  });
});

describe("the platform admin's reach (default deny)", () => {
  it("refuses everything but PLATFORM_ROUTES, for a platform session and for one whose row is gone", () => {
    const people_ = host();
    const platform = people.create({ email: "support@clinicle.example", role: "platform" });
    const session = (signedIn(platform) as { session: SessionRecord }).session;
    expect(people_.platformRefusal(session, "GET", "/api/platform/overview")).toBeNull();
    expect(people_.platformRefusal(session, "GET", "/api/bots")).toMatch(/never its conversations/);
    people.removePlatform(platform.id);
    expect(people_.platformRefusal(session, "GET", "/api/platform/overview")).toMatch(/never its conversations/);
  });

  it("leaves every other session alone", () => {
    const people_ = host();
    const staff = people.create({ email: "staff@clinic.example", role: "staff" });
    expect(people_.platformRefusal((signedIn(staff) as { session: SessionRecord }).session, "GET", "/api/bots")).toBeNull();
    expect(people_.platformRefusal((signedIn(null) as { session: SessionRecord }).session, "GET", "/api/bots")).toBeNull();
  });
});

describe("A20: revoking the owner's sessions", () => {
  it("is refused to an admin and allowed to the owner, for any session of the owner's address", () => {
    const people_ = host();
    const owner = people.create({ email: "owner@clinic.example", role: "owner" });
    const admin = people.create({ email: "admin@clinic.example", role: "admin" });
    const refused = people_.sessionRevokeRefusal(signedIn(admin), { email: "OWNER@clinic.example" });
    expect([refused?.status, refused?.code]).toEqual([403, "owner_only"]);
    expect(people_.sessionRevokeRefusal(signedIn(owner), { email: "admin@clinic.example" })).toBeNull();
    expect(people_.sessionRevokeRefusal(signedIn(admin), { email: "staff@clinic.example" })).toBeNull();
    expect(people_.sessionRevokeRefusal(signedIn(admin), {})).toBeNull();
    expect(people_.sessionRevokeRefusal(LOCAL, { email: "owner@clinic.example" })).toBeNull();
  });
});

describe("A3, K15: who may give a conversation or a bot more freedom", () => {
  const clinic = () => {
    const people_ = host();
    const owner = people.create({ email: "owner@clinic.example", role: "owner" });
    const admin = people.create({ email: "admin@clinic.example", role: "admin" });
    const head = people.create({ email: "head@clinic.example", role: "staff" });
    const staff = people.create({ email: "staff@clinic.example", role: "staff" });
    const platform = people.create({ email: "support@clinicle.example", role: "platform" });
    createTeamRoles(dir).set("Nursing", { members: ["head@clinic.example", "staff@clinic.example"], managers: ["head@clinic.example"], access: "chat" });
    return { people_, owner, admin, head, staff, platform };
  };

  it("on a clinic server: the owner and admins up to the ceiling, the bot's head up to Auto, nobody else", () => {
    const { people_, owner, admin, head, staff, platform } = clinic();
    expect(people_.clinicShared()).toBe(true);
    expect(people_.approvalCap(signedIn(owner), "desk-bot")).toBe("auto");
    ceiling = "full";
    expect(people_.approvalCap(signedIn(owner), "desk-bot")).toBe("full");
    expect(people_.approvalCap(signedIn(admin), "desk-bot")).toBe("full");
    // A paired admin device with no person counts as an admin.
    expect(people_.approvalCap(signedIn(null, ["admin", "client"]), "desk-bot")).toBe("full");
    expect(people_.approvalCap(signedIn(head), "nurse-bot")).toBe("auto");
    expect(people_.approvalCap(signedIn(head), "desk-bot")).toBeNull();
    expect(people_.approvalCap(signedIn(head), "general-bot")).toBeNull();
    expect(people_.approvalCap(signedIn(head), "nurse-chief"), "a Chief in the department is not the head's (C§3.4)").toBeNull();
    expect(people_.approvalCap(signedIn(staff), "nurse-bot")).toBeNull();
    expect(people_.approvalCap(signedIn(null, ["client"]), "nurse-bot")).toBeNull();
    expect(people_.approvalCap(SERVICE, "nurse-bot")).toBeNull();
    expect(people_.approvalCap(signedIn(platform), "nurse-bot")).toBeNull();
    ceiling = "ask";
    expect(people_.approvalCap(signedIn(head), "nurse-bot")).toBe("ask");
  });

  it("refuses widening to those who may not, and anything past their cap; lowering is everyone's", () => {
    const { people_, admin, head, staff } = clinic();
    const widen = people_.approvalRefusal(signedIn(staff), "nurse-bot", "ask", "auto");
    expect([widen?.status, widen?.code, widen?.errorKey]).toEqual([403, "approval_widen", "serverError.approval.widen"]);
    expect(people_.approvalRefusal(signedIn(staff), "nurse-bot", "auto", "ask")).toBeNull();
    expect(people_.approvalRefusal(signedIn(staff), "nurse-bot", "edits", "edits")).toBeNull();
    expect(people_.approvalRefusal(SERVICE, "nurse-bot", "ask", "edits")?.code).toBe("approval_widen");
    expect(people_.approvalRefusal(signedIn(head), "nurse-bot", "ask", "auto")).toBeNull();
    ceiling = "full";
    const past = people_.approvalRefusal(signedIn(head), "nurse-bot", "ask", "full");
    expect([past?.status, past?.code, past?.errorParams]).toEqual([403, "approval_ceiling", { mode: "auto" }]);
    expect(people_.approvalRefusal(signedIn(admin), "desk-bot", "ask", "full")).toBeNull();
    ceiling = "auto";
    expect(people_.approvalRefusal(signedIn(admin), "desk-bot", "ask", "full")?.code).toBe("approval_ceiling");
    // A standing grant (always-allow) widens without a level.
    expect(people_.approvalRefusal(signedIn(staff), "nurse-bot")?.code).toBe("approval_widen");
    expect(people_.approvalRefusal(signedIn(admin), "nurse-bot")).toBeNull();
  });

  it("off a clinic server everyone may widen, up to a ceiling the owner set", () => {
    const people_ = host();
    people.create({ email: "owner@clinic.example", role: "owner" });
    expect(people_.clinicShared()).toBe(false);
    ceiling = "full";
    expect(people_.approvalCap(signedIn(null, ["client"]), "desk-bot")).toBe("full");
    expect(people_.approvalRefusal(signedIn(null, ["client"]), "desk-bot", "ask", "full")).toBeNull();
    expect(people_.approvalRefusal(signedIn(null, ["client"]), "desk-bot")).toBeNull();
    ceiling = "edits";
    expect(people_.approvalRefusal(LOCAL, "desk-bot", "ask", "auto")?.code).toBe("approval_ceiling");
  });
});

describe("A19, X8, K13: owner-only settings and the old sign-in lists", () => {
  const roles = () => {
    const people_ = host();
    const owner = people.create({ email: "owner@clinic.example", role: "owner" });
    const admin = people.create({ email: "admin@clinic.example", role: "admin" });
    return { people_, owner, admin };
  };

  it("leaves the clinic's rules, record keeping and sign-in admins to the owner once one is set", () => {
    const people_ = host();
    const admin = people.create({ email: "admin@clinic.example", role: "admin" });
    const asAdmin = signedIn(admin);
    const current = { signIn: { admins: ["old@clinic.example"], members: [] }, decisions: { retentionDays: 90 }, threads: { maxConcurrentPerBot: 4, eventLogRetentionDays: 30 } };
    const patches = [
      { clinic: { approvalCeiling: "auto" as const } },
      { decisions: { retentionDays: 30 } },
      { threads: { eventLogRetentionDays: 7 } },
      { threads: { eventLogMaxBytes: 1_000_000 } },
      { signIn: { admins: [], members: [] } },
    ];
    for (const patch of patches) expect(people_.configRefusal(asAdmin, patch, current), JSON.stringify(patch)).toBeNull();
    const owner = people.create({ email: "owner@clinic.example", role: "owner" });
    for (const patch of patches) {
      const refused = people_.configRefusal(asAdmin, patch, current);
      expect([refused?.status, refused?.code], JSON.stringify(patch)).toEqual([403, "owner_only"]);
      expect(people_.configRefusal(signedIn(owner), patch, current)).toBeNull();
    }
    // Sending a value unchanged (a whole section saved again) changes nothing the owner keeps.
    expect(people_.configRefusal(asAdmin, { threads: { maxConcurrentPerBot: 6, eventLogRetentionDays: 30 }, decisions: { retentionDays: 90 } }, current)).toBeNull();
    expect(people_.configRefusal(asAdmin, { signIn: { admins: ["OLD@clinic.example"], members: [] } }, current)).toBeNull();
  });

  it("X8: once people are accounts, adds no one to a sign-in list, not even for the owner; removing stays", () => {
    const { people_, owner, admin } = roles();
    const current = { signIn: { admins: ["old@clinic.example"], members: ["member@clinic.example"] } };
    const adds = [
      { signIn: { admins: ["old@clinic.example"], members: ["member@clinic.example", "@clinic.example"] } },
      { signIn: { admins: ["old@clinic.example"], members: ["member@clinic.example", "new@clinic.example"] } },
      { signIn: { admins: ["old@clinic.example", "@clinic.example"], members: ["member@clinic.example"] } },
      { signIn: { admins: ["old@clinic.example", "new@clinic.example"] } },
    ];
    for (const patch of adds) expect(people_.configRefusal(signedIn(owner), patch, current), "before migration").toBeNull();
    people.setMeta("migrated_at", "2026-11-17T00:00:00.000Z");
    for (const patch of adds) {
      for (const who of [signedIn(owner), signedIn(admin), LOCAL]) {
        const refused = people_.configRefusal(who, patch, current);
        expect([refused?.status, refused?.code, refused?.errorKey], JSON.stringify(patch)).toEqual([409, "people_store", "serverError.people.useAccounts"]);
      }
    }
    expect(people_.configRefusal(signedIn(owner), { signIn: { admins: [], members: [] } }, current)).toBeNull();
    expect(people_.configRefusal(signedIn(admin), { signIn: { admins: ["old@clinic.example"], members: [] } }, current)).toBeNull();
    // Anything new to signIn.admins is refused, a member moved up included (K13 as written); moving an admin down to the
    // members (a demotion) is allowed, and the owner's because it changes signIn.admins.
    const promoted = { signIn: { admins: ["old@clinic.example", "member@clinic.example"], members: [] } };
    for (const who of [signedIn(owner), signedIn(admin), LOCAL]) expect(people_.configRefusal(who, promoted, current)?.code).toBe("people_store");
    const demoted = { signIn: { admins: [], members: ["member@clinic.example", "old@clinic.example"] } };
    expect(people_.configRefusal(signedIn(owner), demoted, current)).toBeNull();
    expect(people_.configRefusal(signedIn(admin), demoted, current)?.code).toBe("owner_only");
    // A Cloud home, a hosted workspace or the desktop app is never a clinic: its lists stay as they are.
    expect(host(true).configRefusal(LOCAL, adds[0]!, current)).toBeNull();
  });

  it("keepsAccounts: Settings → People adds accounts exactly where the sign-in lists take no one new", () => {
    expect(host().keepsAccounts()).toBe(false);
    people.setMeta("migrated_at", "2026-11-17T00:00:00.000Z");
    expect(host().keepsAccounts()).toBe(true);
    expect(host(true).keepsAccounts()).toBe(false);
  });

  it("hasAccounts: email sign-in stays on with empty lists only where people are accounts", () => {
    people.create({ email: "bob@x.test", role: "staff" });
    expect(host().hasAccounts()).toBe(false);
    people.setMeta("migrated_at", "2026-11-17T00:00:00.000Z");
    expect(host().hasAccounts()).toBe(true);
    // A hosted workspace or the desktop app: leftover migration rows never turn email sign-in back on.
    expect(host(true).hasAccounts()).toBe(false);
  });

  it("K15: refuses a default for new conversations above the highest level allowed", () => {
    const people_ = host();
    const owner = signedIn(people.create({ email: "owner@clinic.example", role: "owner" }));
    const above = people_.configRefusal(owner, { clinic: { approvalDefault: "full", approvalCeiling: "auto" } }, {});
    expect([above?.status, above?.code, above?.errorKey]).toEqual([400, "default_above_ceiling", "serverError.clinic.defaultAboveCeiling"]);
    expect(people_.configRefusal(owner, { clinic: { approvalDefault: "full" } }, { clinic: { approvalCeiling: "edits" } })?.code).toBe("default_above_ceiling");
    expect(people_.configRefusal(owner, { clinic: { approvalDefault: "full", approvalCeiling: null } }, { clinic: { approvalCeiling: "edits" } })).toBeNull();
    expect(people_.configRefusal(owner, { clinic: { approvalDefault: "edits" } }, { clinic: { approvalCeiling: "auto" } })).toBeNull();
    // Unset, the ceiling is Full on a one-person server and Auto once it is shared.
    expect(people_.configRefusal(owner, { clinic: { approvalDefault: "full" } }, {})).toBeNull();
    people.create({ email: "staff@clinic.example", role: "staff" });
    expect(people_.configRefusal(owner, { clinic: { approvalDefault: "full" } }, {})?.code).toBe("default_above_ceiling");
  });
});

describe("K15: the clinic's approval levels", () => {
  it("starts new conversations at Ask and runs nothing above Auto on a shared server until the owner says otherwise", () => {
    expect(clinicApproval(undefined, { shared: false, hosted: false })).toEqual({ approvalDefault: "full", approvalCeiling: "full" });
    expect(clinicApproval(undefined, { shared: true, hosted: false })).toEqual({ approvalDefault: "ask", approvalCeiling: "auto" });
    expect(clinicApproval({}, { shared: false, hosted: true })).toEqual({ approvalDefault: "ask", approvalCeiling: "full" });
    expect(clinicApproval({ approvalDefault: "edits", approvalCeiling: "full" }, { shared: true, hosted: false })).toEqual({ approvalDefault: "edits", approvalCeiling: "full" });
    expect(clinicApproval({ approvalCeiling: "ask" }, { shared: false, hosted: false })).toEqual({ approvalDefault: "ask", approvalCeiling: "ask" });
  });
});
