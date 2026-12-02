// The staff-list check's planner, pure (docs/features/roles-and-access/SPEC-P34.md P5 §3.4): a read sheet, the clinic as
// it is and the operator's choices in, what an import would do out. The owner row, the admin role names and the pilot
// departments are inputs of each check, never written here. Names are read only to merge repeated rows and to find
// "same name, different rows"; the plan holds counts, row numbers, department names and role names only. The role mapping
// file's saved aliases (SPEC-LEFTOVERS L8) join the split's names, and each gives the clinic roles it names.
import type { ImportPlan } from "../../shared/people-import.ts";
import { MAX_TEAM_MEMBERS } from "../../shared/team-roles.ts";
import { ROLE_TEXT_MAX, type StaffSheet } from "./sheet.ts";
import { splitRoles, type Split } from "./split.ts";

/** people-store.ts NAME_MAX and team-roles.ts DEPARTMENT_NAME_MAX. */
const NAME_MAX = 120;
const DEPARTMENT_NAME_MAX = 60;
const ROWS_MAX = 50;

export interface ImportWorld {
  /** The clinic's departments. */
  departments: string[];
  /** The live clinic roles. */
  roles: { id: string; name: string }[];
  ownerSet: boolean;
  /** Today's clinic accounts, platform excluded. */
  accounts: number;
  /** The saved role aliases: a name for several clinic roles, by id. */
  aliases?: { name: string; roleIds: string[] }[];
}
export interface ImportOptions { pilotDepartments: string[]; adminRoles: string[]; ownerRow: number | null }

export class ImportPlanError extends Error {
  readonly code = "import_unknown_department";
  readonly department: string;
  constructor(department: string) {
    super("a pilot department is not a department in this list");
    this.name = "ImportPlanError";
    this.department = department;
  }
}

/** A saved alias that is, or names, an admin role name: an alias never makes an admin. */
export class ImportAliasError extends Error {
  readonly code = "import_alias_admin_role";
  readonly alias: string;
  constructor(alias: string) {
    super("a role alias is, or names, an admin role name");
    this.name = "ImportAliasError";
    this.alias = alias;
  }
}

const fold = (text: string) => text.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();

interface Person { row: number; name: string; roleText: string; department: string; split: Split }

export function planImport(sheet: StaffSheet, world: ImportWorld, options: ImportOptions): ImportPlan {
  let truncated = false;
  // Every list stops at 50 entries and every sheet text at 400 characters, so a damaged sheet cannot make a huge reply.
  const cap = <T>(list: T[]) => {
    if (list.length > ROWS_MAX) truncated = true;
    return list.slice(0, ROWS_MAX);
  };
  const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max)}…` : text;
  // An alias whose role was deleted, or whose name a clinic role took since, gives nothing (`null`) and blocks. Aliases come
  // first in the vocabulary, so such a name splits as the alias and is reported, never as the role.
  const adminNames = new Set(options.adminRoles.map(fold));
  const live = new Map(world.roles.map(({ id, name }) => [id, name]));
  const aliases = new Map<string, string[] | null>();
  for (const { name, roleIds } of world.aliases ?? []) {
    const names = roleIds.flatMap((id) => live.get(id) ?? []);
    if ([name, ...names].some((one) => adminNames.has(fold(one)))) throw new ImportAliasError(name);
    aliases.set(name.trim(), names.length < roleIds.length || world.roles.some((role) => fold(role.name) === fold(name)) ? null : names);
  }
  const vocabulary = [...aliases.keys(), ...world.roles.map(({ name }) => name), ...options.adminRoles];

  // 1, 2: rows the list marks inactive are left out, and rows identical in every column read are one person.
  let inactiveInSource = 0;
  const repeatedRows: number[] = [];
  const byKey = new Map<string, Person>();
  for (const row of sheet.rows) {
    if (row.status !== null && fold(row.status) !== "active") {
      inactiveInSource += 1;
      continue;
    }
    const key = JSON.stringify([row.name, row.roleText, row.department, row.serial ?? ""].map(fold));
    if (byKey.has(key)) repeatedRows.push(row.row);
    else byKey.set(key, { row: row.row, name: row.name, roleText: row.roleText, department: row.department, split: { kind: "unsplit" } });
  }

  // 3, 4: a name on two different rows, a missing name and an over-long one block the import.
  const missingName: number[] = [];
  const nameTooLong: number[] = [];
  const byName = new Map<string, number[]>();
  const people: Person[] = [];
  for (const person of byKey.values()) {
    if (!person.name) missingName.push(person.row);
    else if (person.name.length > NAME_MAX) nameTooLong.push(person.row);
    else {
      people.push(person);
      byName.set(fold(person.name), [...(byName.get(fold(person.name)) ?? []), person.row]);
    }
  }
  const sameNameGroups = [...byName.values()].filter((rows) => rows.length > 1);
  const sameName = cap(sameNameGroups.map((rows) => ({ rows: cap(rows) })));

  // 5: departments, matched to the clinic's ignoring case and spacing.
  const existing = new Map(world.departments.map((name) => [fold(name), name]));
  const pilot = new Set(options.pilotDepartments.map(fold));
  const departments = new Map<string, ImportPlan["departments"][number]>();
  let noDepartment = 0;
  for (const person of people) {
    if (!person.department) {
      noDepartment += 1;
      continue;
    }
    const key = fold(person.department);
    const department = departments.get(key);
    if (department) department.people += 1;
    else {
      const existingName = existing.get(key);
      departments.set(key, {
        sheetName: clip(person.department, DEPARTMENT_NAME_MAX), people: 1, ...(existingName !== undefined ? { match: "existing", existingName } : { match: person.department.length > DEPARTMENT_NAME_MAX ? "invalid" : "create" }),
        pilot: pilot.has(key),
      });
    }
  }
  for (const department of departments.values()) if (department.people > MAX_TEAM_MEMBERS) department.full = true;
  const unknown = options.pilotDepartments.find((name) => !departments.has(fold(name)));
  if (unknown !== undefined) throw new ImportPlanError(unknown);

  // 6: each role cell split against the clinic's roles and the admin role names; a person counts once per role.
  const known = new Map<string, number>();
  const aliasPeople = new Map([...aliases.keys()].map((name) => [name, 0]));
  const unsplit = new Map<string, number[]>();
  const ambiguous = new Map<string, number[]>();
  let repeatedInCell = 0;
  let noRole = 0;
  for (const person of people) {
    person.split = person.roleText.length > ROLE_TEXT_MAX ? { kind: "unsplit" } : splitRoles(person.roleText, vocabulary);
    if (person.split.kind === "ok") {
      if (!person.split.names.length) noRole += 1;
      if (person.split.repeated) repeatedInCell += 1;
      const names = person.split.names.flatMap((name) => {
        if (!aliases.has(name)) return [name];
        aliasPeople.set(name, aliasPeople.get(name)! + 1);
        return aliases.get(name) ?? [];
      });
      person.split = { ...person.split, names: [...new Set(names)] };
      for (const name of person.split.names) known.set(name, (known.get(name) ?? 0) + 1);
    } else {
      const groups = person.split.kind === "unsplit" ? unsplit : ambiguous;
      groups.set(person.roleText, [...(groups.get(person.roleText) ?? []), person.row]);
    }
  }
  const roleIds = new Map(world.roles.map(({ id, name }) => [fold(name), id]));
  const groupsOf = (groups: Map<string, number[]>) => cap([...groups].map(([text, rows]) => ({ text: clip(text, ROLE_TEXT_MAX), people: rows.length, rows: cap(rows) })));

  // 7, 8: the owner row and the admins are active whatever the pilot; the rest are active in a pilot department.
  const owner = options.ownerRow === null ? undefined : people.find(({ row }) => row === options.ownerRow);
  const ownerRowInvalid = options.ownerRow !== null && owner === undefined;
  const rolesOf = (person: Person) => person.split.kind === "ok" ? person.split.names : [];
  const admins = people.filter((person) => person !== owner && rolesOf(person).some((name) => adminNames.has(fold(name))));
  const active = people.filter((person) => person === owner || admins.includes(person) || (person.department !== "" && pilot.has(fold(person.department)))).length;

  const listed = [...departments.values()];
  const broken = [...aliases.values()].filter((names) => names === null).length;
  const blocking = broken + sameNameGroups.length + missingName.length + nameTooLong.length + (ownerRowInvalid ? 1 : 0)
    + listed.filter(({ match, full }) => match === "invalid" || full).length;
  const plan: ImportPlan = {
    sheet: { name: sheet.sheet, headerRow: sheet.headerRow, dataRows: sheet.rows.length, blankRows: sheet.blankRows },
    people: {
      kept: people.length, repeatedRows: cap(repeatedRows), inactiveInSource, sameName, missingName: cap(missingName), nameTooLong: cap(nameTooLong), noDepartment,
    },
    departments: listed,
    roles: {
      known: [...known].map(([name, count]) => ({ name, roleId: roleIds.get(fold(name)) ?? null, people: count })),
      unsplit: groupsOf(unsplit), ambiguous: groupsOf(ambiguous), repeatedInCell, noRole,
      ...(aliases.size > 0 ? { aliases: [...aliasPeople].map(([name, people]) => ({ name, people, ...(aliases.get(name) === null ? { broken: true as const } : {}) })) } : {}),
    },
    top: {
      owner: owner ? { row: owner.row, department: owner.department, roles: rolesOf(owner), ownerAlreadySet: world.ownerSet } : null,
      ...(ownerRowInvalid ? { ownerRowInvalid: true as const } : {}),
      admins: { rows: cap(admins.map(({ row }) => row)) },
    },
    accounts: { existing: world.accounts, wouldCreate: people.length, active, held: people.length - active },
    blocking,
    apply: { available: false, code: "import_needs_usernames" },
  };
  return truncated ? { ...plan, truncated: true } : plan;
}
