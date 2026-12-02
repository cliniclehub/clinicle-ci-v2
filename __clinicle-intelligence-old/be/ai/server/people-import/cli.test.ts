// SPEC-P34.md P5 §4 tests 30 to 33: `openmausbot people import FILE --dry-run` on a data folder, made-up people only.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ImportPlan } from "../../shared/people-import.ts";
import { runPeopleCommand } from "../cli-people.ts";
import type { PasswordIo } from "../cli-password.ts";
import { createPeopleStore, PEOPLE_FILE } from "../people-store.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { P6_BASE_PEOPLE_SCHEMA, P6_BASE_PERMISSIONS_SCHEMA } from "../testing/people-p6-base.ts";
import { P34_ALIASES_INSERT, P34_ALIASES_SCHEMA } from "../testing/people-p34-aliases.ts";
import { STAFF_LIST_NAMES, STAFF_LIST_PRIVATE, staffListFixture } from "../testing/xlsx-fixture.ts";

const WAITS = "Importing waits for username sign-in. You can check a list now; the import itself opens when people can sign in with a username.";
let dir: string;
let files: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-people-import-"));
  files = mkdtempSync(join(tmpdir(), "omb-people-import-file-"));
  file = join(files, "made-up staff list.xlsx");
  writeFileSync(file, staffListFixture());
});
afterEach(async () => {
  await removeTempDir(dir);
  await removeTempDir(files);
});

async function run(argv: string[]) {
  const lines: string[] = [];
  const errors: string[] = [];
  const io: PasswordIo = { log: (line) => lines.push(line), error: (line) => errors.push(line), interactive: false, ask: async () => "", secret: async () => "", piped: async () => "" };
  const code = await runPeopleCommand(["people", "import", ...argv, "--data-dir", dir], io);
  return { code, out: lines.join("\n"), err: errors.join("\n") };
}
const OPTIONS = ["--pilot", "RECEPTION", "--pilot", "FINANCE", "--admin-role", "Super Admin", "--admin-role", "SysAdmin", "--owner-row", "3"];
const checksum = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

describe("openmausbot people import", () => {
  it("30: without --dry-run says the import waits for usernames and exits 2", async () => {
    expect(await run([file])).toEqual({ code: 2, out: "", err: WAITS });
    expect((await run(["--dry-run"])).code).toBe(2);
  });

  it("31: prints counts and problems without a name, a mobile, a date or the file path; --json is the plan", async () => {
    const text = await run([file, "--dry-run", ...OPTIONS]);
    expect(text.code).toBe(0);
    expect(text.out).toContain('Sheet "Sheet1", header on row 2: 12 data rows, 1 blank.');
    expect(text.out).toContain("People: 11 (1 repeated row collapsed: row 11).");
    expect(text.out).toContain('"Store ManagerSecretary" (1 person, row 7)');
    expect(text.out).toContain("Admins: 1 (row 5).");
    expect(text.out).toContain("Accounts: 11 would be created waiting for first sign-in: 8 active (pilot: RECEPTION, FINANCE; and the top roles), 3 held.");
    expect(text.out).toContain("Blocking problems: 0. Importing waits for username sign-in.");
    const json = await run([file, "--dry-run", "--json", ...OPTIONS]);
    expect(json.code).toBe(0);
    const plan = JSON.parse(json.out) as ImportPlan;
    expect(plan).toMatchObject({ people: { kept: 11 }, accounts: { existing: 0, wouldCreate: 11, active: 8, held: 3 }, apply: { available: false } });
    for (const said of [text.out + text.err, json.out + json.err]) {
      for (const value of [...STAFF_LIST_NAMES, ...STAFF_LIST_PRIVATE, "05000000", file, files, "made-up staff list"]) expect(said).not.toContain(value);
    }
  });

  it("32: reads people.db while a server holds it open, and leaves the data folder as it was", async () => {
    const seed = createPeopleStore(join(dir, PEOPLE_FILE));
    seed.create({ email: "owner@clinic.example", name: "Made Up Owner", role: "owner" });
    seed.create({ email: "nia@clinic.example", role: "staff" });
    seed.create({ email: "support@clinicle.example", role: "platform" });
    seed.permissions.write(seed.permissions.generation(), { kind: "role.create", id: "r_0000000000000001", name: "nurse", description: "" }, "test");
    seed.close();
    writeFileSync(join(dir, "section-contexts.json"), JSON.stringify({ version: 1, sections: ["Finance"], contexts: {}, memoryKeys: {} }));
    const folder = () => ({ names: readdirSync(dir).sort(), people: checksum(join(dir, PEOPLE_FILE)), sections: checksum(join(dir, "section-contexts.json")) });
    const before = folder();
    const store = createPeopleStore(join(dir, PEOPLE_FILE));
    try {
      const json = await run([file, "--dry-run", "--json", ...OPTIONS]);
      expect(json.code).toBe(0);
      const plan = JSON.parse(json.out) as ImportPlan;
      expect(plan.accounts.existing).toBe(2);
      expect(plan.top.owner!.ownerAlreadySet).toBe(true);
      expect(plan.roles.known).toContainEqual({ name: "nurse", roleId: "r_0000000000000001", people: 1 });
      expect(plan.departments.find(({ sheetName }) => sheetName === "FINANCE")).toMatchObject({ match: "existing", existingName: "Finance" });
    } finally {
      store.close();
    }
    expect((await run([file, "--dry-run", ...OPTIONS])).code).toBe(0);
    expect(folder()).toEqual(before);
    expect(existsSync(join(dir, "admin-activity"))).toBe(false);
    // With the server stopped it writes nothing beside people.db, so a folder it cannot write to reads the same.
    chmodSync(dir, 0o555);
    try {
      if (process.getuid?.() !== 0) expect((await run([file, "--dry-run", ...OPTIONS])).code).toBe(0);
    } finally {
      chmodSync(dir, 0o755);
    }
    expect(folder()).toEqual(before);
  });

  it("32b: counts this organisation's people and roles only, not another's rows in the file", async () => {
    const seed = createPeopleStore(join(dir, PEOPLE_FILE));
    seed.create({ email: "nia@clinic.example", role: "staff" });
    seed.close();
    const raw = new DatabaseSync(join(dir, PEOPLE_FILE));
    raw.exec(`INSERT INTO people (id, email, name, role, status, created_at, updated_at, workspace_id) VALUES
      ('u_otherowner', 'owner@other.example', '', 'owner', 'active', 1, 1, 'ws_other'), ('u_otherstaff', 'staff@other.example', '', 'staff', 'active', 1, 1, 'ws_other');
      INSERT INTO permission_roles (id, name, created_at, created_by, updated_at, updated_by, workspace_id) VALUES ('r_0000000000000002', 'theirs', 1, 'x', 1, 'x', 'ws_other')`);
    raw.close();
    const plan = JSON.parse((await run([file, "--dry-run", "--json", ...OPTIONS])).out) as ImportPlan;
    expect(plan.accounts.existing).toBe(1);
    expect(plan.top.owner!.ownerAlreadySet).toBe(false);
    expect(plan.roles.known.map(({ name }) => name)).not.toContain("theirs");
  });

  it("33: an unknown --pilot department exits 1 with the department sentence", async () => {
    expect(await run([file, "--dry-run", "--pilot", "Radiology"])).toEqual({ code: 1, out: "", err: "There is no department called Radiology in this list." });
  });

  it("a file it cannot read exits 1 with words, and an empty data folder is an empty clinic", async () => {
    writeFileSync(file, "not a workbook");
    expect(await run([file, "--dry-run"])).toEqual({ code: 1, out: "", err: "This file could not be read as an Excel workbook (.xlsx)." });
    expect(await run([join(files, "missing.xlsx"), "--dry-run"])).toEqual({ code: 1, out: "", err: "This file could not be read as an Excel workbook (.xlsx)." });
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("openmausbot people import with the saved role aliases (SPEC-LEFTOVERS L8)", () => {
  const INVENTORY = "r_0000000000000011";
  const PHARMACY = "r_0000000000000012";
  const seed = () => {
    const store = createPeopleStore(join(dir, PEOPLE_FILE));
    store.permissions.write(store.permissions.generation(), { kind: "batch", writes: [
      { kind: "role.create", id: INVENTORY, name: "Store Manager Inventory", description: "" }, { kind: "role.create", id: PHARMACY, name: "Store Manager Pharmacy", description: "" },
      { kind: "role.create", id: "r_0000000000000013", name: "Secretary", description: "" },
      { kind: "aliases.set", aliases: [{ name: "Store Manager", roleIds: [INVENTORY, PHARMACY] }] },
    ] }, "test");
    store.close();
  };

  it("reads them from people.db: the alias gives both roles and is counted by people", async () => {
    seed();
    const json = await run([file, "--dry-run", "--json", ...OPTIONS]);
    expect(json.code).toBe(0);
    const plan = JSON.parse(json.out) as ImportPlan;
    expect(plan.roles.aliases).toEqual([{ name: "Store Manager", people: 1 }]);
    expect(plan.roles.known).toEqual(expect.arrayContaining([{ name: "Store Manager Inventory", roleId: INVENTORY, people: 1 }, { name: "Store Manager Pharmacy", roleId: PHARMACY, people: 1 },
      { name: "Secretary", roleId: "r_0000000000000013", people: 1 }]));
    expect(plan.roles.unsplit.map(({ text }) => text)).not.toContain("Store ManagerSecretary");
    const text = await run([file, "--dry-run", ...OPTIONS]);
    expect(text.out).toContain('Aliases: "Store Manager" (1 person).');
    for (const value of STAFF_LIST_NAMES) expect(text.out + json.out).not.toContain(value);
  });

  it("says when a role an alias names was deleted, as a blocking problem", async () => {
    seed();
    const store = createPeopleStore(join(dir, PEOPLE_FILE));
    store.permissions.write(store.permissions.generation(), { kind: "role.delete", id: PHARMACY }, "test");
    store.close();
    const text = await run([file, "--dry-run", ...OPTIONS]);
    expect(text.out).toContain('Aliases: "Store Manager" (1 person; no longer matches the clinic\'s roles: import the role mapping again).');
    expect(text.out).toContain("Blocking problems: 1.");
  });

  it("refuses an alias that is an admin role name with exit 1 and the sentence", async () => {
    seed();
    expect(await run([file, "--dry-run", "--admin-role", "store manager"])).toEqual({ code: 1, out: "",
      err: "The role alias Store Manager is, or names, an admin role name. An alias never makes an admin: take that name out of the admin role names, or change the role mapping file." });
  });

  it("SPEC-P6 T §3.3: never reads another organisation's aliases from the file", async () => {
    seed();
    const db = new DatabaseSync(join(dir, PEOPLE_FILE));
    db.exec("UPDATE permission_role_aliases SET workspace_id = 'ws_other'");
    db.close();
    const plan = JSON.parse((await run([file, "--dry-run", "--json", ...OPTIONS])).out) as ImportPlan;
    expect(plan.roles.aliases).toBeUndefined();
    expect(plan.roles.unsplit).toContainEqual({ text: "Store ManagerSecretary", people: 1, rows: [7] });
  });

  it("SPEC-P6 T §3.3: reads a roles/phase34 people.db no new server has opened whole, its aliases too", async () => {
    const db = new DatabaseSync(join(dir, PEOPLE_FILE));
    db.exec(P6_BASE_PEOPLE_SCHEMA + P6_BASE_PERMISSIONS_SCHEMA + P34_ALIASES_SCHEMA);
    const role = db.prepare("INSERT INTO permission_roles (id, name, created_at, created_by, updated_at, updated_by) VALUES (?, ?, 1, 'test', 1, 'test')");
    role.run(INVENTORY, "Store Manager Inventory");
    role.run(PHARMACY, "Store Manager Pharmacy");
    role.run("r_0000000000000013", "Secretary");
    db.prepare(P34_ALIASES_INSERT).run("Store Manager", INVENTORY, 1, "test");
    db.prepare(P34_ALIASES_INSERT).run("Store Manager", PHARMACY, 1, "test");
    db.close();
    const plan = JSON.parse((await run([file, "--dry-run", "--json", ...OPTIONS])).out) as ImportPlan;
    expect(plan.roles.aliases).toEqual([{ name: "Store Manager", people: 1 }]);
    const after = new DatabaseSync(join(dir, PEOPLE_FILE), { readOnly: true });
    expect(after.prepare("SELECT count(*) AS n FROM pragma_table_info('permission_role_aliases') WHERE name = 'workspace_id'").get(), "the dry run changes nothing").toEqual({ n: 0 });
    after.close();
  });

  it("reads a people.db from before aliases as a clinic without them", async () => {
    seed();
    const db = new DatabaseSync(join(dir, PEOPLE_FILE));
    db.exec("DROP TABLE permission_role_aliases");
    db.close();
    const plan = JSON.parse((await run([file, "--dry-run", "--json", ...OPTIONS])).out) as ImportPlan;
    expect(plan.roles.aliases).toBeUndefined();
    expect(plan.roles.unsplit).toContainEqual({ text: "Store ManagerSecretary", people: 1, rows: [7] });
  });
});
