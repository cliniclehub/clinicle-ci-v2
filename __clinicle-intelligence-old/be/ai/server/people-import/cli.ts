// `openmausbot people import FILE --dry-run` (docs/features/roles-and-access/SPEC-P34.md P5 §3.7): checks a staff list
// against the clinic and prints counts and problems, never a name, a mobile, a date or the file's path. It opens people.db
// read-only (never through createPeopleStore, whose schema writes) and writes nothing, so it runs beside a running
// server. Importing itself waits for username sign-in (Slice 8): without --dry-run it says so and exits 2.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

import type { ImportPlan } from "../../shared/people-import.ts";
import { departmentsIn } from "../cli-people.ts";
import type { PasswordIo } from "../cli-password.ts";
import { dataHome } from "../data-dir.ts";
import { PEOPLE_FILE } from "../people-store.ts";
import { roleAliases } from "../permissions/store.ts";
import { scopedDb } from "../tenancy/scoped.ts";
import { PEOPLE_TABLES } from "../tenancy/tables.ts";
import { USER_ERROR, userError, type UserErrorKey } from "../user-errors.ts";
import { ImportAliasError, ImportPlanError, planImport, type ImportOptions, type ImportWorld } from "./plan.ts";
import { IMPORT_FILE_MAX_BYTES, readStaffSheet, SheetError, type SheetErrorCode } from "./sheet.ts";

const IMPORT_USAGE = "openmausbot people import FILE --dry-run [--pilot DEPARTMENT]… [--admin-role ROLE]… [--owner-row N] [--json] [--data-dir DIR]";
const SHEET_WORDS: Record<SheetErrorCode, UserErrorKey> = {
  import_too_large: "serverError.import.tooLarge", import_unreadable: "serverError.import.unreadable",
  import_no_header: "serverError.import.noHeader", import_too_many_rows: "serverError.import.tooManyRows",
};

interface ImportCommand { file?: string; dryRun: boolean; json: boolean; dataDir?: string; options: ImportOptions }

function parse(argv: string[]): ImportCommand | { error: string } {
  const command: ImportCommand = { dryRun: false, json: false, options: { pilotDepartments: [], adminRoles: [], ownerRow: null } };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const next = argv[i + 1];
    const value = () => {
      if (next === undefined || next.startsWith("--")) return undefined;
      i += 1;
      return next;
    };
    if (arg === "--dry-run") command.dryRun = true;
    else if (arg === "--json") command.json = true;
    else if (arg === "--data-dir" || arg === "--pilot" || arg === "--admin-role" || arg === "--owner-row") {
      const given = value();
      if (given === undefined) return { error: `${arg} needs a value\n${IMPORT_USAGE}` };
      if (arg === "--data-dir") command.dataDir = resolve(given);
      else if (arg === "--pilot") command.options.pilotDepartments.push(given);
      else if (arg === "--admin-role") command.options.adminRoles.push(given);
      else {
        const row = Number(given);
        if (!Number.isInteger(row) || row < 1 || row > 100_000) return { error: `--owner-row needs a row number from 1 to 100000\n${IMPORT_USAGE}` };
        command.options.ownerRow = row;
      }
    } else if (!arg.startsWith("--") && command.file === undefined) command.file = arg;
    else return { error: `unknown argument "${arg}"\n${IMPORT_USAGE}` };
  }
  return command.file === undefined ? { error: IMPORT_USAGE } : command;
}

/** The clinic as people.db and section-contexts.json hold it, read without writing; no file is an empty clinic. */
function worldOf(dataDir: string): ImportWorld {
  const world: ImportWorld = { departments: departmentsIn(dataDir), roles: [], ownerSet: false, accounts: 0 };
  const file = join(dataDir, PEOPLE_FILE);
  if (!existsSync(file)) return world;
  // A read-only connection to a WAL database still makes -wal and -shm when they are missing, and cannot remove them as
  // the last to close. With no -wal beside it (no server has it open, and the last one checkpointed), the file holds
  // every write, so it is opened immutable: no lock, no -shm, nothing written. A running server's -wal is read through.
  const at = pathToFileURL(file);
  if (!existsSync(`${file}-wal`)) at.searchParams.set("immutable", "1");
  const db = new DatabaseSync(at, { readOnly: true });
  try {
    // This clinic's rows only (SPEC-P6 T §3.3). A file no new server has opened has no organisation id and holds one clinic
    // by construction: it is read whole, as before.
    const ws = (db.prepare("SELECT value FROM people_meta WHERE key = 'workspace_id'").get() as { value: string } | undefined)?.value;
    const sql = ws ? scopedDb(db, ws, PEOPLE_TABLES) : undefined;
    const count = (scoped: string, whole: string) => ((sql ? sql.get(scoped) : db.prepare(whole).get()) as { n: number }).n;
    world.ownerSet = count("SELECT count(*) AS n FROM people WHERE role = 'owner' AND workspace_id = :ws", "SELECT count(*) AS n FROM people WHERE role = 'owner'") > 0;
    world.accounts = count("SELECT count(*) AS n FROM people WHERE role <> 'platform' AND workspace_id = :ws", "SELECT count(*) AS n FROM people WHERE role <> 'platform'");
    world.roles = (sql ? sql.all("SELECT id, name FROM permission_roles WHERE deleted_at IS NULL AND workspace_id = :ws ORDER BY created_at, id")
      : db.prepare("SELECT id, name FROM permission_roles WHERE deleted_at IS NULL ORDER BY created_at, id").all()) as ImportWorld["roles"];
    // A people.db no server of this version has opened yet has no aliases table: a clinic without aliases.
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'permission_role_aliases'").get()) {
      world.aliases = roleAliases((sql ? sql.all("SELECT name, role_id FROM permission_role_aliases WHERE workspace_id = :ws ORDER BY rowid")
        : db.prepare("SELECT name, role_id FROM permission_role_aliases ORDER BY rowid").all()) as Array<{ name: string; role_id: string }>);
    }
    return world;
  } finally {
    db.close();
  }
}

const rowsOf = (rows: number[]) => `${rows.length === 1 ? "row" : "rows"} ${rows.join(", ")}`;
const listOf = (names: string[]) => names.length ? ` (${names.join(", ")})` : "";
const peopleOf = (people: number) => `${people} ${people === 1 ? "person" : "people"}`;
const groupsOf = (groups: { text: string; people: number; rows: number[] }[]) =>
  groups.length ? groups.map(({ text, people, rows }) => `"${text}" (${peopleOf(people)}, ${rowsOf(rows)})`).join("; ") : "none";

/** The plan in words: counts, row numbers, department and role names. */
function planLines(plan: ImportPlan): string[] {
  const { people, roles, top, accounts } = plan;
  const departments = (match: ImportPlan["departments"][number]["match"]) => plan.departments.filter((department) => department.match === match).map(({ sheetName }) => sheetName);
  const [matched, created, invalid] = [departments("existing"), departments("create"), departments("invalid")];
  const full = plan.departments.filter((department) => department.full).map(({ sheetName }) => sheetName);
  const owner = top.owner;
  return [
    `Sheet "${plan.sheet.name}", header on row ${plan.sheet.headerRow}: ${plan.sheet.dataRows} data rows, ${plan.sheet.blankRows} blank.`,
    `People: ${people.kept}${people.repeatedRows.length ? ` (${people.repeatedRows.length} repeated ${people.repeatedRows.length === 1 ? "row" : "rows"} collapsed: ${rowsOf(people.repeatedRows)})` : ""}.` +
      (people.inactiveInSource ? ` Inactive in the list, left out: ${people.inactiveInSource}.` : "") +
      ` Same name, different rows: ${people.sameName.length ? people.sameName.map(({ rows }) => rowsOf(rows)).join("; ") : "none"}.` +
      ` Missing names: ${people.missingName.length ? rowsOf(people.missingName) : "none"}.` +
      (people.nameTooLong.length ? ` Names over 120 characters: ${rowsOf(people.nameTooLong)}.` : ""),
    `Departments: ${matched.length} match${listOf(matched)}, ${created.length} to create${listOf(created)}, ${invalid.length} invalid${listOf(invalid)}.` +
      (full.length ? ` Over 500 people: ${full.join(", ")}.` : "") + ` No department: ${people.noDepartment}.`,
    `Roles: ${roles.known.length} known. Could not split: ${groupsOf(roles.unsplit)}. Ambiguous: ${groupsOf(roles.ambiguous)}. A role twice in one cell: ${roles.repeatedInCell}.` +
      (roles.aliases ? ` Aliases: ${roles.aliases.map(({ name, people, broken }) => `"${name}" (${peopleOf(people)}${broken ? "; no longer matches the clinic's roles: import the role mapping again" : ""})`).join("; ")}.` : ""),
    owner ? `Owner: row ${owner.row} (${[owner.department || "no department", ...(owner.roles.length ? [owner.roles.join(", ")] : [])].join("; ")}). ` +
      (owner.ownerAlreadySet ? "An owner is already set: this row is created as an admin, and the owner hands over in People." : "No owner is set yet: this row is created as an admin, and is made the owner afterwards.")
      : top.ownerRowInvalid ? "Owner: the row given is not a person in this list (blocking)." : "Owner: no row given (--owner-row N).",
    `Admins: ${top.admins.rows.length}${top.admins.rows.length ? ` (${rowsOf(top.admins.rows)})` : ""}.`,
    `Accounts: ${accounts.wouldCreate} would be created waiting for first sign-in: ${accounts.active} active (pilot: ${plan.departments.filter(({ pilot }) => pilot).map(({ sheetName }) => sheetName).join(", ") || "none"}; and the top roles), ${accounts.held} held.`,
    `The clinic has ${accounts.existing} accounts now; nobody in the list is matched to them until usernames exist.`,
    ...(plan.truncated ? ["Some row lists were cut at 50 rows."] : []),
    `Blocking problems: ${plan.blocking}. Importing waits for username sign-in.`,
  ];
}

export async function runPeopleImport(argv: string[], io: PasswordIo): Promise<number> {
  const command = parse(argv);
  if ("error" in command) {
    io.error(command.error);
    return 2;
  }
  if (!command.dryRun) {
    io.error(USER_ERROR["serverError.import.needsUsernames"]);
    return 2;
  }
  let bytes: Uint8Array;
  try {
    if (statSync(command.file!).size > IMPORT_FILE_MAX_BYTES) {
      io.error(USER_ERROR["serverError.import.tooLarge"]);
      return 1;
    }
    bytes = readFileSync(command.file!);
  } catch {
    io.error(USER_ERROR["serverError.import.unreadable"]);
    return 1;
  }
  let plan: ImportPlan;
  try {
    const sheet = await readStaffSheet(bytes);
    plan = planImport(sheet, worldOf(command.dataDir ?? (process.env.OMB_DATA_DIR || join(dataHome(), ".openmausbot"))), command.options);
  } catch (error) {
    if (error instanceof SheetError) io.error(USER_ERROR[SHEET_WORDS[error.code]]);
    else if (error instanceof ImportPlanError) io.error(userError("serverError.import.unknownDepartment", { department: error.department }).error);
    else if (error instanceof ImportAliasError) io.error(userError("serverError.import.aliasAdminRole", { alias: error.alias }).error);
    else throw error;
    return 1;
  }
  if (command.json) io.log(JSON.stringify(plan, null, 2));
  else for (const line of planLines(plan)) io.log(line);
  return 0;
}
