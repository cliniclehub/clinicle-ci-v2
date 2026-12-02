import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PASSWORD_ACCOUNTS_FILE } from "./password-accounts.ts";
import { migratePeople } from "./people-migration.ts";
import { createPeopleStore, PEOPLE_FILE, type PeopleStore } from "./people-store.ts";
import { removeTempDir } from "./testing/cleanup.ts";

let dir: string;
let people: PeopleStore;
let lines: string[];
let env: NodeJS.ProcessEnv = {};
const migrate = () => migratePeople({ dataDir: dir, people, env, log: (line) => lines.push(line) });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-people-migration-"));
  people = createPeopleStore(join(dir, PEOPLE_FILE), { now: () => 1_000 });
  lines = [];
  env = {};
});
afterEach(async () => {
  people.close();
  await removeTempDir(dir);
});

describe("moving the sign-in lists and passwords into people.db", () => {
  it("makes rows of named addresses and email-named password accounts, skips the rest, and rewrites neither file", () => {
    const config = JSON.stringify({ signIn: { admins: ["Ada@Clinic.example", "@clinic.example"], members: ["di@other.example", "ada@clinic.example", "@other.example"] }, port: 8799 }, null, 2);
    const passwords = JSON.stringify({ version: 1, accounts: [
      { username: "bo@clinic.example", hash: "scrypt$bo", scopes: ["admin", "client"], updatedAt: 5 },
      { username: "cy@other.example", hash: "scrypt$cy", scopes: ["client"], updatedAt: 5 },
      { username: "frontdesk", hash: "scrypt$fd", scopes: ["admin", "client"], updatedAt: 5 },
    ] }, null, 2);
    writeFileSync(join(dir, "config.json"), config);
    writeFileSync(join(dir, PASSWORD_ACCOUNTS_FILE), passwords);

    migrate();
    const rows = people.list().map((person) => [person.email, person.role, person.hasPassword, person.mustChangePassword, person.createdBy]).sort();
    expect(rows).toEqual([
      ["ada@clinic.example", "admin", false, false, "migration"],
      ["bo@clinic.example", "admin", true, false, "migration"],
      ["cy@other.example", "staff", true, false, "migration"],
      ["di@other.example", "staff", false, false, "migration"],
    ]);
    expect(people.passwordHash(people.byEmail("bo@clinic.example")!.id)).toBe("scrypt$bo");
    expect(people.passwordHash(people.byEmail("cy@other.example")!.id)).toBe("scrypt$cy");
    expect(JSON.parse(people.meta("migrated")!)).toEqual({ admins: 1, members: 1, passwords: 2, skipped: 1 });
    expect(people.meta("migrated_at")).toEqual(expect.any(String));
    expect(lines).toEqual(["people: moved 1 admins, 1 staff and 2 passwords into people.db; 1 password accounts without an email address were not moved and can no longer sign in (add them with openmausbot people add EMAIL)"]);

    expect(readFileSync(join(dir, "config.json"), "utf8")).toBe(config);
    expect(readFileSync(join(dir, PASSWORD_ACCOUNTS_FILE), "utf8")).toBe(passwords);

    writeFileSync(join(dir, "config.json"), JSON.stringify({ signIn: { members: ["late@clinic.example"] } }));
    migrate();
    expect(people.list()).toHaveLength(4);
    expect(lines).toHaveLength(1);
  });

  it("marks an empty server migrated, with nothing to say about skipped accounts", () => {
    migrate();
    expect(people.list()).toEqual([]);
    expect(JSON.parse(people.meta("migrated")!)).toEqual({ admins: 0, members: 0, passwords: 0, skipped: 0 });
    expect(lines).toEqual(["people: moved 0 admins, 0 staff and 0 passwords into people.db"]);
  });

  it("an admin through the effective lists or an admin password account is admin: a domain admin named in members, a member with an admin password, a password-only admin", () => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ signIn: { admins: ["@clinic.example"], members: ["bob@clinic.example", "@other.example", "mia@other.example", "kim@other.example"] } }));
    writeFileSync(join(dir, PASSWORD_ACCOUNTS_FILE), JSON.stringify({ version: 1, accounts: [
      { username: "mia@other.example", hash: "scrypt$mia", scopes: ["admin", "client"], updatedAt: 5 },
      { username: "dom@clinic.example", hash: "scrypt$dom", scopes: ["client"], updatedAt: 5 },
      { username: "solo@elsewhere.example", hash: "scrypt$solo", scopes: ["admin", "client"], updatedAt: 5 },
    ] }));
    migrate();
    const roles = Object.fromEntries(people.list().map((person) => [person.email, person.role]));
    expect(roles).toEqual({ "bob@clinic.example": "admin", "mia@other.example": "admin", "kim@other.example": "staff", "dom@clinic.example": "admin", "solo@elsewhere.example": "admin" });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/; 2 addresses are admins through the sign-in lists although they were named as members/);
    expect(lines[0]).not.toMatch(/@/);
  });

  it("leaves an admin when the only admin is a password account of an address a members @domain also covers", () => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ signIn: { members: ["@clinic.example"] } }));
    writeFileSync(join(dir, PASSWORD_ACCOUNTS_FILE), JSON.stringify({ version: 1, accounts: [{ username: "admin@clinic.example", hash: "scrypt$a", scopes: ["admin", "client"], updatedAt: 5 }] }));
    migrate();
    expect(people.list().map((person) => [person.email, person.role])).toEqual([["admin@clinic.example", "admin"]]);
  });

  it("reads the effective lists: the environment's list wins over config.json, and entries are lowercased", () => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ signIn: { admins: ["@Clinic.Example"], members: ["bob@clinic.example", "Cy@Other.example"] } }));
    env = { OMB_SIGNIN_EMAILS: "@clinic.example" };
    migrate();
    expect(Object.fromEntries(people.list().map((person) => [person.email, person.role]))).toEqual({ "bob@clinic.example": "admin", "cy@other.example": "staff" });
  });

  it("matches an uppercase @domain admin entry in config.json", () => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ signIn: { admins: ["@Clinic.Example"], members: ["bob@clinic.example"] } }));
    migrate();
    expect(people.byEmail("bob@clinic.example")!.role).toBe("admin");
  });

  it("does not migrate, and does not mark it done, while signin-password.json is unreadable; a repaired file migrates at the next start", () => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ signIn: { members: ["bo@clinic.example"] } }));
    for (const broken of ["{ not json", JSON.stringify({ version: 2, accounts: [] }), JSON.stringify({ version: 1, accounts: [{ username: "ada@clinic.example", hash: "x", scopes: ["nope"], updatedAt: 1 }] })]) {
      writeFileSync(join(dir, PASSWORD_ACCOUNTS_FILE), broken);
      lines = [];
      migrate();
      expect(people.meta("migrated_at")).toBeNull();
      expect(people.list()).toEqual([]);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^people: .*signin-password\.json.*not readable.*nothing was migrated.*next start/);
      expect(lines[0]).not.toContain("ada@clinic.example");
    }
    writeFileSync(join(dir, PASSWORD_ACCOUNTS_FILE), JSON.stringify({ version: 1, accounts: [{ username: "ada@clinic.example", hash: "scrypt$ada", scopes: ["admin", "client"], updatedAt: 1 }] }));
    lines = [];
    migrate();
    expect(people.meta("migrated_at")).toEqual(expect.any(String));
    expect(people.list().map((person) => [person.email, person.role]).sort()).toEqual([["ada@clinic.example", "admin"], ["bo@clinic.example", "staff"]]);
  });
});
